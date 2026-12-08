#!/usr/bin/env python3
"""Session Summary —— 记录服务 v2（把每次 osu! 运行的统计落成一份权威 JSON）

counter 是网页，写不了磁盘；由这个常驻小服务接收它推过来的数据：

    GET  http://127.0.0.1:8788/run     -> {ok, run, record}
         run  = {runId, pid, startedAt, startedAtIso} | null
         record = 该 run 的权威档案（无则 null）。纯 GET 绝不创建文件。
    GET  http://127.0.0.1:8788/health  -> 旧字段 + version + run 信息
    POST http://127.0.0.1:8788/session body = {counter, sentAt, clientId, runId, session:{...}}
         -> {ok, file, runId, record}

分场的权威身份 = **osu!.exe 的 PID + 进程精确创建时间**（runId = "osu:<pid>:<creationMs>"，
见 tools/record_identity.py），不用网页的 session.startedAt。同一次运行的多页面（不同
localStorage / startedAt）写同一个 canonical 文件；档案按成绩身份幂等合并、绝不回退、
绝不按展示上限裁剪。时长按同 run 所有区间求 **并集**，多页面不重复计时。

只用标准库：http.server + ctypes。
启动：pythonw tools/session-recorder.py
      python  tools/session-recorder.py --port 8788 --sessions-dir <dir>
      python  tools/session-recorder.py --shutdown     # 向 loopback 发关闭请求
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import threading
import time
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import record_identity  # noqa: E402  （Win32 进程身份，与脚本同目录）

HOST = "127.0.0.1"
PORT = 8788
BASE_DIR = Path(__file__).resolve().parent.parent          # counter 目录
SESSIONS_DIR = BASE_DIR / "sessions"
INDEX_FILE = SESSIONS_DIR / "index.json"
LOG_FILE = SESSIONS_DIR / "recorder.log"
OSU_EXE = "osu!.exe"

SERVER_VERSION = "2.0"
RECORD_VERSION = 2
FINALIZE_DELAY_S = 6          # osu! 退出后多久给这一节补 endedAt
WATCH_INTERVAL_S = 3          # 有进行中的一节时：多久看一次进程身份
IDLE_INTERVAL_S = 10          # 没有进行中的一节时：只睡，不枚举进程
INDEX_LIMIT = 300             # 仅 index 列表分页上限；档案永不因此删除
MAX_BODY_BYTES = 8 * 1024 * 1024
ATTEMPT_CLUSTER_MS = 750      # 同 checksum 的转场事件近邻聚簇阈值
LEGACY_TIME_TOLERANCE_MS = 5000

STATE = {
    "run": None,          # 当前这一节的 run 信息 dict
    "file": None,         # 当前这一节的 Path
    "finalized": False,   # 当前这一节是否已补 endedAt
    "last_write": 0.0,    # 最近一次写入时间（决定退出后多久收尾）
    "known": {},          # runId -> 文件名（本进程观察过的历史 run）
}
LOCK = threading.RLock()


class BadRequest(Exception):
    status = 400


class PayloadTooLarge(Exception):
    status = 413


class UnknownRun(Exception):
    status = 409


class MissingRunId(Exception):
    status = 428


def reset_state() -> None:
    with LOCK:
        STATE.clear()
        STATE.update(run=None, file=None, finalized=False, last_write=0.0, known={})


# --------------------------------------------------------------------------- 日志
def log(message: str) -> None:
    line = f"{datetime.now().strftime('%Y-%m-%d %H:%M:%S')} {message}"
    print(line, flush=True)
    try:
        SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
        with LOG_FILE.open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass


# ------------------------------------------------------------------- 进程身份
def current_identity():
    try:
        with LOCK:
            tracked = STATE["run"]
            prefer = tracked["runId"] if (tracked and not STATE["finalized"]) else None
        return record_identity.find_process_identity(OSU_EXE, prefer_run_id=prefer)
    except Exception:            # noqa: BLE001 —— 探测失败一律当“没在跑”，不让服务挂
        return None


def run_info_from_identity(identity) -> dict | None:
    if identity is None:
        return None
    epoch = identity.created_epoch_ms
    return {
        "runId": identity.run_id,
        "pid": int(identity.pid),
        "creationMs": int(identity.created_filetime_ms),
        "startedAt": int(epoch),
        "startedAtIso": _iso_from_ms(epoch),
    }


def get_current_run() -> dict | None:
    return run_info_from_identity(current_identity())


# --------------------------------------------------------------------- 小工具
def _iso_from_ms(ms) -> str | None:
    if ms is None:
        return None
    return datetime.fromtimestamp(float(ms) / 1000, tz=timezone.utc).isoformat()


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _int(value, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value) if math.isfinite(value) else default
    if isinstance(value, str) and value.strip():
        try:
            return int(float(value))
        except ValueError:
            return default
    return default


def _num(value, default: float = 0.0) -> float:
    if isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(value) else default
    return default


def _ms(value):
    """把毫秒数或 ISO 时间字符串解析成 epoch 毫秒；无法解析返回 None。"""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value) if math.isfinite(value) else None
    if isinstance(value, str) and value.strip():
        text = value.strip()
        try:
            return int(float(text))
        except ValueError:
            pass
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(parsed.timestamp() * 1000)
    return None


def _blank(value) -> bool:
    return value is None or value == "" or (isinstance(value, (int, float))
                                            and not isinstance(value, bool) and value == 0)


def _checksum_from_key(key):
    if isinstance(key, str) and key.startswith("k|"):
        parts = key.split("|")
        if len(parts) >= 2 and parts[1]:
            return parts[1]
    return None


def _play_key(play: dict) -> str:
    score_id = _int(play.get("scoreId"))
    if score_id > 0:
        return f"id:{score_id}"
    key = play.get("key")
    if isinstance(key, str) and key:
        return key
    return "k|{}|{}|{}|{}|{}".format(
        play.get("checksum") or "", _int(play.get("score")),
        _num(play.get("accuracy")), _int(play.get("maxCombo")), play.get("createdAt") or "")


def _bridge_equal(a: dict, b: dict) -> bool:
    """晚到 scoreId 的身份桥：checksum + createdAt + mode + player + mods 全等。"""
    checksum = a.get("checksum") or b.get("checksum") or ""
    if not checksum or (a.get("checksum") or "") != (b.get("checksum") or ""):
        return False
    created = a.get("createdAt") or b.get("createdAt") or ""
    if not created or (a.get("createdAt") or "") != (b.get("createdAt") or ""):
        return False
    for field in ("mode", "playerName", "mods"):
        if str(a.get(field) or "") != str(b.get(field) or ""):
            return False
    return True


def _merge_fields(target: dict, source: dict) -> None:
    """Fill missing data; explicit newer result revisions may correct nonzero values.

    Unversioned legacy snapshots keep conservative max semantics. They cannot
    overwrite a result whose per-play updatedAt has already been confirmed.
    """
    incoming_stamp = _ms(source.get("updatedAt")) or 0
    target_stamp = _ms(target.get("updatedAt")) or 0
    newer = incoming_stamp > target_stamp
    for field, value in source.items():
        if field in ("runId", "key", "updatedAt"):
            continue
        current = target.get(field)
        if field == "at":
            incoming_at = _ms(value)
            old_at = _ms(current)
            if incoming_at and (not old_at or incoming_at < old_at):
                target[field] = incoming_at
        elif _blank(current):
            if not _blank(value):
                target[field] = value
        elif field == "scoreId":
            continue
        elif newer and not _blank(value) and value not in ("?", "未知谱面"):
            if field not in ("checksum", "createdAt"):
                target[field] = value
        elif not incoming_stamp and not target_stamp:
            if (isinstance(value, (int, float)) and not isinstance(value, bool)
                    and isinstance(current, (int, float)) and not isinstance(current, bool)
                    and math.isfinite(value) and value > current):
                target[field] = value
    if newer:
        target["updatedAt"] = incoming_stamp
    if _int(target.get("scoreId")) > 0:
        target["key"] = f"id:{_int(target['scoreId'])}"


def _add_play(record: dict, play: dict) -> None:
    plays = record["plays"]
    normalized = dict(play)
    normalized["runId"] = record["runId"]
    if not normalized.get("checksum"):
        checksum = _checksum_from_key(play.get("key"))
        if checksum:
            normalized["checksum"] = checksum

    key = _play_key(normalized)
    for existing in plays:
        if isinstance(existing, dict) and _play_key(existing) == key:
            _merge_fields(existing, normalized)
            return

    for existing in plays:
        if not isinstance(existing, dict) or not _bridge_equal(existing, normalized):
            continue
        existing_id = _int(existing.get("scoreId"))
        incoming_id = _int(normalized.get("scoreId"))
        if existing_id > 0 and incoming_id > 0 and existing_id != incoming_id:
            continue                                   # 两个不同非零 scoreId 绝不合并
        _merge_fields(existing, normalized)
        return

    plays.append(normalized)


def _belongs(item_run_id, time_value, run_id: str, run_started_ms) -> bool:
    """明细是否属于当前 run：带 runId 的必须严格相等；旧格式按时间审慎兼容。"""
    if isinstance(item_run_id, str) and item_run_id.strip():
        return item_run_id.strip() == run_id
    ms = _ms(time_value)
    if ms is None or run_started_ms is None:
        return False                                   # 未知时间不归属于新 run
    return ms >= int(run_started_ms) - LEGACY_TIME_TOLERANCE_MS


def _parse_interval(interval):
    if not isinstance(interval, (list, tuple)) or len(interval) < 2:
        return None
    start = _ms(interval[0])
    end = _ms(interval[1])
    if start is None or end is None:
        return None
    if end < start:
        start, end = end, start
    if end == start:
        return None
    run_id = interval[2] if len(interval) > 2 and isinstance(interval[2], str) else None
    return start, end, run_id


def _compact_intervals(intervals, run_id: str) -> list:
    """同一场只存已确认区间的并集。即使只有 1ms 的断档也保留。"""
    spans = []
    for row in intervals:
        parsed = _parse_interval(row)
        if parsed:
            start, end, owner = parsed
            if not owner or owner == run_id:
                spans.append((start, end))

    merged = []
    for start, end in sorted(spans):
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end, run_id])
    return merged


def _count_attempt_clusters(events) -> int:
    groups: dict[str, list[int]] = {}
    for event in events:
        groups.setdefault(str(event.get("checksum") or ""), []).append(_int(event.get("at")))
    total = 0
    for times in groups.values():
        times.sort()
        previous = None
        for moment in times:
            if previous is None or moment - previous > ATTEMPT_CLUSTER_MS:
                total += 1
            previous = moment
    return total


def _recompute_summary(record: dict) -> None:
    plays = record["plays"]
    pp_total = score_total = miss_total = 0
    accuracy_sum = 0.0
    grades: dict[str, int] = {}
    with_pp = []
    for play in plays:
        if not isinstance(play, dict):
            continue
        pp_total += _num(play.get("pp"))
        score_total += _int(play.get("score"))
        miss_total += _int(play.get("misses"))
        accuracy_sum += _num(play.get("accuracy"))
        grade = str(play.get("grade") or "?")
        grades[grade] = grades.get(grade, 0) + 1
        if _num(play.get("pp")) > 0:
            with_pp.append(play)

    record["playCount"] = len(plays)
    record["ppTotal"] = round(pp_total, 2)
    record["scoreTotal"] = score_total
    record["missTotal"] = miss_total
    record["accAvg"] = round(accuracy_sum / len(plays), 2) if plays else 0.0
    record["grades"] = grades

    pool = with_pp or [play for play in plays if isinstance(play, dict)]
    if pool:
        best = max(pool, key=lambda play: (_num(play.get("pp")), _int(play.get("score"))))
        record["best"] = {
            "map": best.get("map"), "pp": round(_num(best.get("pp")), 2),
            "accuracy": round(_num(best.get("accuracy")), 2),
            "grade": best.get("grade"), "score": _int(best.get("score")),
        }
    else:
        record["best"] = None


# ------------------------------------------------------------------ 磁盘读写
def write_atomic(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def _read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _load_record(path: Path) -> dict:
    data = _read_json(path) if path.exists() else None
    if isinstance(data, dict):
        data.setdefault("plays", [])
        data.setdefault("clients", [])
        data.setdefault("sessionStartedAts", [])
        data.setdefault("intervals", [])
        data.setdefault("attemptEvents", [])
        return data
    return {"version": RECORD_VERSION, "plays": [], "clients": [],
            "sessionStartedAts": [], "intervals": [], "attemptEvents": []}


def update_index(record: dict, file_name: str) -> None:
    index = []
    if INDEX_FILE.exists():
        data = _read_json(INDEX_FILE)
        if isinstance(data, list):
            index = data
    entry = {
        "file": file_name,
        "runId": record.get("runId"),
        "osuStartedAt": record.get("osuStartedAt"),
        "counterStartedAt": record.get("counterStartedAt"),
        "endedAt": record.get("endedAt"),
        "playCount": record.get("playCount"),
        "attempts": record.get("attempts"),
        "ppTotal": record.get("ppTotal"),
        "accAvg": record.get("accAvg"),
        "playSeconds": record.get("playSeconds"),
        "grades": record.get("grades"),
        "best": record.get("best"),
    }
    index = [item for item in index
             if not (isinstance(item, dict) and item.get("file") == file_name)]
    index.insert(0, entry)
    write_atomic(INDEX_FILE, index[:INDEX_LIMIT])


def _filename_usable(path: Path, run_id: str) -> bool:
    if not path.exists():
        return True
    data = _read_json(path)
    return isinstance(data, dict) and data.get("runId") == run_id


def _new_file_path(epoch_ms: int, run_id: str) -> Path:
    """沿用「osu! 启动时间」命名；同名但非本 run（含无 runId 的旧文件）→ 加序号，不覆盖。"""
    base = datetime.fromtimestamp(int(epoch_ms) / 1000).strftime("%Y-%m-%d %H-%M-%S")
    for index in range(1, 10_000):
        name = f"{base}.json" if index == 1 else f"{base} ({index}).json"
        path = SESSIONS_DIR / name
        if _filename_usable(path, run_id):
            return path
    return SESSIONS_DIR / f"{base} (overflow-{run_id.rsplit(':', 1)[-1]}).json"


def _find_file_for_run(run_id: str):
    known = STATE["known"].get(run_id)
    if known:
        path = SESSIONS_DIR / known
        if path.exists():
            return path
    current = STATE["file"]
    if current and current.exists():
        data = _read_json(current)
        if isinstance(data, dict) and data.get("runId") == run_id:
            STATE["known"][run_id] = current.name
            return current
    if SESSIONS_DIR.exists():
        for path in sorted(SESSIONS_DIR.glob("*.json")):
            if path.name == INDEX_FILE.name:
                continue
            data = _read_json(path)
            if isinstance(data, dict) and data.get("runId") == run_id:
                STATE["known"][run_id] = path.name
                return path
    return None


def _resolve_or_create_file(run_info: dict, run_id: str) -> Path:
    existing = _find_file_for_run(run_id)
    if existing is not None:
        STATE["known"][run_id] = existing.name
        return existing
    path = _new_file_path(run_info["startedAt"], run_id)
    STATE["known"][run_id] = path.name
    return path


def _ensure_current_file(current: dict):
    tracked = STATE["run"]
    if tracked is None or tracked.get("runId") != current["runId"]:
        if tracked is not None:
            finalize_run(tracked["runId"])          # 快速切进程：先把旧 run 收尾
        STATE["run"] = dict(current)
        STATE["file"] = None
        STATE["finalized"] = False
    if STATE["file"] is None:
        STATE["file"] = _resolve_or_create_file(STATE["run"], current["runId"])
        log(f"新的一节 {STATE['file'].name}（{current['runId']}）")
    return STATE["file"], STATE["run"]


# ------------------------------------------------------------------- 合并写入
def _merge_into_record(record: dict, payload: dict, session: dict, run_id: str,
                       run_info, is_current: bool) -> None:
    record["version"] = RECORD_VERSION
    record["runId"] = run_id
    record.setdefault("plays", [])
    record.setdefault("clients", [])
    record.setdefault("sessionStartedAts", [])
    record.setdefault("intervals", [])
    record.setdefault("attemptEvents", [])

    if run_info:
        record["pid"] = run_info["pid"]
        record["runStartedAt"] = run_info["startedAt"]
        record["runStartedAtIso"] = run_info["startedAtIso"]
        record["osuStartedAt"] = run_info["startedAtIso"]

    counter = payload.get("counter")
    if isinstance(counter, str) and counter:
        record["counter"] = counter

    client_id = payload.get("clientId") or payload.get("counter")
    if isinstance(client_id, str) and client_id and client_id not in record["clients"]:
        record["clients"].append(client_id)

    record["revision"] = max(_int(record.get("revision")), _int(session.get("revision")))

    counter_started_ms = _ms(session.get("startedAt"))
    if counter_started_ms is not None:
        iso_start = _iso_from_ms(counter_started_ms)
        if not record.get("counterStartedAt"):
            record["counterStartedAt"] = iso_start
        if iso_start not in record["sessionStartedAts"]:
            record["sessionStartedAts"].append(iso_start)

    run_started_ms = run_info["startedAt"] if run_info else _ms(record.get("runStartedAt"))

    for play in session.get("plays") or []:
        if not isinstance(play, dict):
            continue
        if not _belongs(play.get("runId"), play.get("createdAt"), run_id, run_started_ms):
            continue
        _add_play(record, play)

    for interval in session.get("intervals") or []:
        parsed = _parse_interval(interval)
        if not parsed:
            continue
        start, end, interval_run_id = parsed
        if not _belongs(interval_run_id, start, run_id, run_started_ms):
            continue
        record["intervals"].append([start, end, run_id])

    record["intervals"] = _compact_intervals(record["intervals"], run_id)

    for event in session.get("attemptEvents") or []:
        if not isinstance(event, dict):
            continue
        at = _ms(event.get("at"))
        if at is None or not _belongs(event.get("runId"), at, run_id, run_started_ms):
            continue
        checksum = str(event.get("checksum") or "")
        if not any(_int(e.get("at")) == at and str(e.get("checksum") or "") == checksum
                   for e in record["attemptEvents"]):
            record["attemptEvents"].append({"at": at, "checksum": checksum, "runId": run_id})

    clustered = _count_attempt_clusters(record["attemptEvents"])
    reported = _int(session.get("attempts"))
    record["attempts"] = max(_int(record.get("attempts")), clustered, reported)

    legacy_play_ms = max(_int(record.get("legacyPlayMs")), _int(session.get("playMs")))
    record["legacyPlayMs"] = legacy_play_ms
    if record["intervals"]:
        record["playMs"] = sum(end - start for start, end, _ in record["intervals"])
        record["estimatedLegacyTime"] = False
    else:
        record["playMs"] = legacy_play_ms
        record["estimatedLegacyTime"] = legacy_play_ms > 0
    record["playSeconds"] = round(record["playMs"] / 1000)

    _recompute_summary(record)
    record["updatedAt"] = _iso_now()
    record.setdefault("endedAt", None)              # 绝不清空已有 endedAt


def store_session(payload: dict):
    with LOCK:
        current = get_current_run()
        session = payload.get("session")
        if not isinstance(session, dict):
            session = {}

        run_id = None
        for candidate in (payload.get("runId"), session.get("runId")):
            if isinstance(candidate, str) and candidate.strip():
                run_id = candidate.strip()
                break
        if run_id is None:
            raise MissingRunId("legacy payload without runId（旧协议 428）")
        if record_identity.parse_run_id(run_id) is None:
            raise BadRequest(f"malformed runId: {run_id!r}")

        is_current = current is not None and current["runId"] == run_id
        if is_current:
            path, run_info = _ensure_current_file(current)
        else:
            path = _find_file_for_run(run_id)
            if path is None:
                raise UnknownRun(f"unknown run {run_id}")
            run_info = None

        record = _load_record(path)
        _merge_into_record(record, payload, session, run_id, run_info, is_current)
        write_atomic(path, record)
        update_index(record, path.name)
        if is_current:
            STATE["last_write"] = time.time()
        return path, record, run_id


def finalize_run(run_id: str) -> bool:
    with LOCK:
        path = _find_file_for_run(run_id)
        if path is None or not path.exists():
            return False
        record = _read_json(path)
        if not isinstance(record, dict) or record.get("endedAt"):
            return False
        record["endedAt"] = _iso_now()
        write_atomic(path, record)
        update_index(record, path.name)
        if STATE["run"] and STATE["run"].get("runId") == run_id:
            STATE["finalized"] = True
        log(f"本次结束 {path.name}（{record.get('playCount')} 把 / {record.get('ppTotal')}pp）")
        return True


def finalize_current() -> None:
    tracked = STATE["run"]
    if tracked:
        finalize_run(tracked["runId"])


# ------------------------------------------------------------------- 看门循环
def watch_once() -> None:
    """一个 tick：真正读一次进程身份（不只判断有没有 osu）。"""
    with LOCK:
        tracked = STATE["run"]
        if tracked is None or STATE["finalized"]:
            return
        current = get_current_run()
        if current is None:
            if time.time() - float(STATE["last_write"] or 0.0) > FINALIZE_DELAY_S:
                finalize_run(tracked["runId"])
            return
        if current["runId"] != tracked["runId"]:
            finalize_run(tracked["runId"])       # 快速切进程：旧 run 收尾
            STATE["run"] = None
            STATE["file"] = None
            STATE["finalized"] = False


def watch_osu() -> None:
    while True:
        try:
            watch_once()
        except Exception as error:            # noqa: BLE001
            log(f"看门循环出错: {error!r}")
        active = STATE["run"] is not None and not STATE["finalized"]
        time.sleep(WATCH_INTERVAL_S if active else IDLE_INTERVAL_S)


# ------------------------------------------------------------------ HTTP 服务
def _finite_float(text: str) -> float:
    value = float(text)
    if not math.isfinite(value):
        raise ValueError(f"non-finite number: {text}")
    return value


def _reject_constant(text: str):
    raise ValueError(f"non-finite number: {text}")


def _is_loopback_origin(origin: str | None) -> bool:
    """只允许本机回环 Origin（127.0.0.1 / localhost / [::1]），阻止外网页面读写本机记录。"""
    if not origin or not isinstance(origin, str):
        return False
    parsed = urlsplit(origin.strip())
    if parsed.scheme not in ("http", "https"):
        return False
    if parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment:
        return False
    try:
        _ = parsed.port
    except ValueError:
        return False
    return parsed.hostname in ("127.0.0.1", "localhost", "::1")


class Handler(BaseHTTPRequestHandler):
    server_version = f"SessionSummaryRecorder/{SERVER_VERSION}"

    def log_message(self, fmt, *args):   # 不把每个请求刷进日志
        return

    # ---------------------------------------------------------------- 工具
    def _cors(self) -> None:
        origin = self.headers.get("Origin")
        self.send_header("Vary", "Origin")
        if _is_loopback_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin.strip())
            self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Max-Age", "600")

    def _reject_disallowed_origin(self) -> bool:
        origin = self.headers.get("Origin")
        if origin and not _is_loopback_origin(origin):
            self._json(403, {"ok": False, "error": "origin not allowed"})
            return True
        return False

    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict:
        raw_length = self.headers.get("Content-Length")
        try:
            length = int(raw_length or 0)
        except (TypeError, ValueError):
            raise BadRequest("bad Content-Length")
        if length < 0:
            raise BadRequest("bad Content-Length")
        if length > MAX_BODY_BYTES:
            raise PayloadTooLarge("body too large")
        body = self.rfile.read(length)
        if len(body) != length:
            raise BadRequest("truncated body")
        if not body:
            raise BadRequest("empty body")
        try:
            payload = json.loads(body, parse_float=_finite_float, parse_constant=_reject_constant)
        except (ValueError, TypeError) as error:
            raise BadRequest(f"bad json: {error}")
        if not isinstance(payload, dict):
            raise BadRequest("payload must be a JSON object")
        return payload

    # ---------------------------------------------------------------- GET
    def do_OPTIONS(self):
        if self._reject_disallowed_origin():
            return
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        if self._reject_disallowed_origin():
            return
        route = self.path.split("?")[0].rstrip("/")
        if route in ("", "/health"):
            return self._health()
        if route == "/run":
            return self._run()
        self._json(404, {"ok": False, "error": "not found"})

    def _health(self) -> None:
        current = get_current_run()
        tracked = STATE["run"]
        osu_started = current["startedAtIso"] if current else (tracked or {}).get("startedAtIso")
        path = _find_file_for_run(current["runId"]) if current else None
        self._json(200, {
            "ok": True,
            "version": SERVER_VERSION,
            "sessionsDir": str(SESSIONS_DIR),
            "osuRunning": current is not None,
            "osuStartedAt": osu_started,
            "currentFile": path.name if path else None,
            "run": current,
            "runId": current["runId"] if current else None,
        })

    def _run(self) -> None:
        current = get_current_run()
        record = None
        if current:
            path = _find_file_for_run(current["runId"])
            if path is not None:
                record = _load_record(path)
        self._json(200, {"ok": True, "run": current, "record": record})

    # ---------------------------------------------------------------- POST
    def do_POST(self):
        if self._reject_disallowed_origin():
            return
        route = self.path.split("?")[0].rstrip("/")
        if route == "/__shutdown":
            return self._shutdown()
        if route != "/session":
            self._json(404, {"ok": False, "error": "not found"})
            return

        try:
            payload = self._read_json()
        except PayloadTooLarge as error:
            self._json(413, {"ok": False, "error": str(error)})
            return
        except BadRequest as error:
            self._json(400, {"ok": False, "error": str(error)})
            return

        try:
            path, record, run_id = store_session(payload)
        except MissingRunId as error:
            self._json(428, {"ok": False, "error": str(error)})
            return
        except UnknownRun as error:
            self._json(409, {"ok": False, "error": str(error)})
            return
        except BadRequest as error:
            self._json(400, {"ok": False, "error": str(error)})
            return
        except Exception as error:            # noqa: BLE001 —— 任何异常都不能让服务挂
            log(f"写入失败: {error!r}")
            self._json(500, {"ok": False, "error": f"{type(error).__name__}: {error}"})
            return

        self._json(200, {"ok": True, "file": path.name, "runId": run_id, "record": record})

    def _shutdown(self) -> None:
        if self.client_address[0] not in ("127.0.0.1", "::1"):
            self._json(403, {"ok": False, "error": "loopback only"})
            return
        self._json(200, {"ok": True, "shuttingDown": True})
        threading.Thread(target=self.server.shutdown, daemon=True).start()


class RecorderServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _request_shutdown(host: str, port: int) -> int:
    request = urllib.request.Request(
        f"http://{host}:{port}/__shutdown", data=b"", method="POST")
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            print(response.read().decode("utf-8"))
        return 0
    except Exception as error:            # noqa: BLE001
        print(f"shutdown request failed: {error!r}")
        return 1


def _apply_paths(sessions_dir) -> None:
    global SESSIONS_DIR, INDEX_FILE, LOG_FILE
    SESSIONS_DIR = Path(sessions_dir)
    INDEX_FILE = SESSIONS_DIR / "index.json"
    LOG_FILE = SESSIONS_DIR / "recorder.log"


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Session Summary recorder")
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--host", default=HOST)
    parser.add_argument("--sessions-dir", default=None)
    parser.add_argument("--once", action="store_true", help="自检一次就退出")
    parser.add_argument("--shutdown", action="store_true", help="向运行中的服务发关闭请求")
    return parser.parse_args(argv)


def main(argv=None) -> int:
    global PORT, HOST
    args = parse_args(sys.argv[1:] if argv is None else argv)
    PORT = args.port
    HOST = args.host
    if args.sessions_dir:
        _apply_paths(args.sessions_dir)

    if args.shutdown:
        return _request_shutdown(HOST, PORT)

    SESSIONS_DIR.mkdir(parents=True, exist_ok=True)

    if args.once:
        identity = current_identity()
        print(f"osu! 进程: {identity.run_id if identity else '没在跑'}")
        print(f"记录目录: {SESSIONS_DIR}")
        return 0

    threading.Thread(target=watch_osu, daemon=True).start()
    server = RecorderServer((HOST, PORT), Handler)
    log(f"记录服务 v{SERVER_VERSION} 已启动 http://{HOST}:{PORT} → {SESSIONS_DIR}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        with LOCK:
            finalize_current()
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())

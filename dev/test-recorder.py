#!/usr/bin/env python3
"""Session Summary 记录服务 —— 隔离回归测试。

原则：
  * import 生产模块（tools/session-recorder.py 与 tools/record_identity.py）后，
    把所有磁盘路径重定向到本测试自己的 scratch 临时目录；绝不碰生产 sessions/。
  * HTTP 用随机 loopback 端口，测完关闭；绝不向生产 8788 发 fixture。
  * 进程身份用注入口（monkeypatch current_identity）驱动，不依赖真实 osu!。
  * 每个用例读回磁盘 JSON 判定，而不是只看 HTTP 响应。

运行：python dev/test-recorder.py
"""
from __future__ import annotations

import importlib.util
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOLS = HERE.parent / "tools"
SCRATCH_ROOT = Path(os.environ.get("TMPDIR") or (Path.home() / "AppData/Local/hermes/cache/scratch")) / "session-recorder-tests"


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


ident = _load("record_identity_under_test", TOOLS / "record_identity.py")
rec = _load("session_recorder_under_test", TOOLS / "session-recorder.py")
_ORIG_CURRENT_IDENTITY = rec.current_identity


# ===========================================================================
# 1. 进程身份 / runId
# ===========================================================================
class TestRunIdentity(unittest.TestCase):
    def test_make_and_parse_run_id_roundtrip(self):
        run_id = ident.make_run_id(12352, 133324651636630000)
        self.assertEqual(run_id, "osu:12352:133324651636630000")
        self.assertEqual(ident.parse_run_id(run_id), (12352, 133324651636630000))

    def test_parse_run_id_rejects_garbage(self):
        for bad in ["", "osu:", "osu:abc:def", "12352:99", "osu:12352",
                    "osu:12352:99:extra", "osu:-1:99", "osu:12352:-5",
                    "osu:12352:99 ", " other:1:2", None, 123]:
            with self.subTest(bad=bad):
                self.assertIsNone(ident.parse_run_id(bad))

    def test_identity_run_id_matches_contract_format(self):
        identity = ident.ProcessIdentity(pid=9876, created_filetime_ms=133324651636630000)
        self.assertEqual(identity.run_id, "osu:9876:133324651636630000")
        self.assertIsNotNone(ident.parse_run_id(identity.run_id))

    def test_epoch_ms_conversion_offsets_1601_to_1970(self):
        identity = ident.ProcessIdentity(pid=1, created_filetime_ms=11644473600000 + 1000)
        self.assertEqual(identity.created_epoch_ms, 1000)

    def test_find_process_identity_for_current_process(self):
        pid = os.getpid()
        identity = ident.identity_for_pid(pid)
        self.assertIsNotNone(identity, "无法读取本进程创建时间（句柄/64 位截断？）")
        self.assertEqual(identity.pid, pid)
        expected = _powershell_start_ms(pid)
        if expected is not None:
            self.assertLess(abs(identity.created_epoch_ms - expected), 3000,
                            "本进程创建时间与系统值偏差过大")

    def test_find_process_identity_prefers_live_tracked_run_over_transient_child(self):
        orig_list = ident.list_pids
        orig_for_pid = ident.identity_for_pid
        main = ident.ProcessIdentity(pid=33504, created_filetime_ms=13441197188275)
        ghost = ident.ProcessIdentity(pid=32912, created_filetime_ms=13441199916299)
        by_pid = {main.pid: main, ghost.pid: ghost}
        try:
            ident.list_pids = lambda _exe: list(by_pid.keys())
            ident.identity_for_pid = lambda pid: by_pid.get(pid)
            self.assertEqual(ident.find_process_identity("osu!.exe"), ghost)
            self.assertEqual(
                ident.find_process_identity("osu!.exe", prefer_run_id=main.run_id),
                main,
            )
            del by_pid[main.pid]
            self.assertEqual(
                ident.find_process_identity("osu!.exe", prefer_run_id=main.run_id),
                ghost,
            )
        finally:
            ident.list_pids = orig_list
            ident.identity_for_pid = orig_for_pid


def _powershell_start_ms(pid: int):
    """独立的第三方对照：PowerShell 的 StartTime（不可用则返回 None）。"""
    try:
        import subprocess
        out = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             f"(Get-Process -Id {pid} -ErrorAction Stop).StartTime.ToUniversalTime().Subtract("
             "[datetime]'1970-01-01').TotalMilliseconds"],
            capture_output=True, text=True, timeout=30,
        )
        text = out.stdout.strip()
        if out.returncode == 0 and text:
            return int(float(text))
    except Exception:
        return None
    return None


# ===========================================================================
# 2. 记录服务 HTTP 行为
# ===========================================================================
RUN_EPOCH = 1_791_342_000_000          # 假想 osu! 启动的 epoch 毫秒
RUN_FILETIME = RUN_EPOCH + ident.EPOCH_OFFSET_MS


def iso(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat()


class RecorderHTTPBase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="rec-", dir=str(SCRATCH_ROOT)))
        sessions = self.tmp / "sessions"
        sessions.mkdir()
        rec.SESSIONS_DIR = sessions
        rec.INDEX_FILE = sessions / "index.json"
        rec.LOG_FILE = sessions / "recorder.log"
        rec.reset_state()

        self.identity = ident.ProcessIdentity(pid=4242, created_filetime_ms=RUN_FILETIME)
        rec.current_identity = lambda: self.identity
        rec.log = lambda *args, **kwargs: None      # 测试输出保持干净

        self.server = rec.ThreadingHTTPServer(("127.0.0.1", 0), rec.Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        shutil.rmtree(self.tmp, ignore_errors=True)

    # --------------------------------------------------------------- helpers
    @property
    def run_id(self) -> str:
        return self.identity.run_id

    def run_for(self, pid: int, epoch_ms: int) -> ident.ProcessIdentity:
        return ident.ProcessIdentity(pid=pid, created_filetime_ms=epoch_ms + ident.EPOCH_OFFSET_MS)

    def sessions_files(self):
        return sorted(p for p in rec.SESSIONS_DIR.glob("*.json") if p.name != "index.json")

    def read(self, path: Path) -> dict:
        return json.loads(path.read_text(encoding="utf-8"))

    @staticmethod
    def _read_error(error):
        try:
            data = error.read()
            return json.loads(data) if data else {}
        except Exception:
            return {}
        finally:
            error.close()

    def get(self, route: str):
        try:
            with urllib.request.urlopen(f"{self.url}{route}", timeout=5) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, self._read_error(error)

    def post(self, payload, *, raw_body=None):
        body = raw_body if raw_body is not None else json.dumps(payload).encode()
        request = urllib.request.Request(
            f"{self.url}/session", data=body,
            headers={"Content-Type": "application/json"}, method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, self._read_error(error)

    def mk_play(self, index: int, run_id=None, **overrides) -> dict:
        play = {
            "at": RUN_EPOCH + 1000 * (index + 1),
            "key": f"id:{5000 + index}",
            "scoreId": 5000 + index,
            "checksum": f"cs{index:08d}",
            "map": "Fixture Artist - Title [Hard]",
            "artist": "Fixture", "title": "Title", "diff": "Hard",
            "mode": "mania", "stars": 4.2, "mods": "NM", "grade": "S",
            "score": 900000 + index, "accuracy": 98.0,
            "pp": 100.0 + index, "fcPp": 90.0, "maxCombo": 123, "misses": 1,
            "playerName": "tester", "createdAt": iso(RUN_EPOCH + 1000 * (index + 1)),
            "runId": run_id if run_id is not None else self.run_id,
        }
        play.update(overrides)
        return play

    def payload(self, run_id=..., *, plays=(), intervals=(), attempt_events=(),
                session_started=None, revision=1, sent_at=None, play_ms=None,
                attempts=None, counter="Session Summary by Hermes", client_id="pageA"):
        if run_id is ...:
            run_id = self.run_id
        session = {
            "version": 1,
            "startedAt": session_started if session_started is not None else RUN_EPOCH,
            "runId": run_id, "revision": revision,
            "plays": list(plays), "intervals": [list(iv) for iv in intervals],
            "attemptEvents": list(attempt_events),
        }
        if play_ms is not None:
            session["playMs"] = play_ms
        if attempts is not None:
            session["attempts"] = attempts
        return {
            "counter": counter, "sentAt": sent_at if sent_at is not None else RUN_EPOCH + 100_000,
            "clientId": client_id, "runId": run_id, "session": session,
        }


class TestRecorderContract(RecorderHTTPBase):
    def test_health_keeps_old_fields_and_adds_version_and_run(self):
        status, body = self.get("/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["version"], "2.0")
        for field in ("sessionsDir", "osuRunning", "osuStartedAt", "currentFile"):
            self.assertIn(field, body, f"旧字段 {field} 丢失")
        self.assertTrue(body["osuRunning"])
        self.assertEqual(body["run"]["runId"], self.run_id)
        self.assertEqual(body["run"]["pid"], 4242)
        self.assertEqual(body["run"]["startedAt"], RUN_EPOCH)
        self.assertEqual(body["run"]["startedAtIso"], iso(RUN_EPOCH))
        self.assertEqual(body["runId"], self.run_id)

    def test_get_run_returns_run_and_null_record_before_any_post(self):
        status, body = self.get("/run")
        self.assertEqual(status, 200)
        self.assertEqual(body["run"]["runId"], self.run_id)
        self.assertIsNone(body["record"])
        self.assertEqual(self.sessions_files(), [], "纯 GET 不得创建 session 文件")

    def test_get_run_null_when_no_osu(self):
        self.identity = None  # type: ignore[assignment]
        status, body = self.get("/run")
        self.assertEqual(status, 200)
        self.assertIsNone(body["run"])
        self.assertIsNone(body["record"])
        self.assertEqual(self.sessions_files(), [])

    def test_post_returns_file_runid_record(self):
        status, body = self.post(self.payload(plays=[self.mk_play(0)]))
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["runId"], self.run_id)
        self.assertTrue((rec.SESSIONS_DIR / body["file"]).exists())
        self.assertEqual(body["record"]["runId"], self.run_id)
        self.assertEqual(body["record"]["playCount"], 1)
        index = json.loads(rec.INDEX_FILE.read_text(encoding="utf-8"))
        self.assertEqual(index[0]["file"], body["file"])
        self.assertEqual(index[0]["runId"], self.run_id)
        self.assertEqual(index[0]["playCount"], 1)

    def test_get_run_after_post_reads_back_record(self):
        self.post(self.payload(plays=[self.mk_play(0)]))
        status, body = self.get("/run")
        self.assertEqual(status, 200)
        self.assertEqual(body["run"]["runId"], self.run_id)
        self.assertIsNotNone(body["record"])
        self.assertEqual(body["record"]["playCount"], 1)
        self.assertEqual(body["record"]["runId"], self.run_id)

    def test_legacy_payload_without_runid_is_428(self):
        payload = self.payload()
        payload.pop("runId")
        payload["session"].pop("runId")
        status, body = self.post(payload)
        self.assertEqual(status, 428)
        self.assertFalse(body["ok"])
        self.assertEqual(self.sessions_files(), [], "缺 runId 的旧协议不得偷用当前进程命名")

    def test_unknown_run_is_409(self):
        self.identity = None  # type: ignore[assignment]
        status, body = self.post(self.payload(run_id="osu:999:1"))
        self.assertEqual(status, 409)
        self.assertEqual(self.sessions_files(), [])

    def test_malformed_runid_is_400(self):
        status, body = self.post(self.payload(run_id="bogus"))
        self.assertEqual(status, 400)

    def test_oversize_body_is_rejected(self):
        original = rec.MAX_BODY_BYTES
        rec.MAX_BODY_BYTES = 512
        try:
            status, _ = self.post(None, raw_body=b"x" * 4096)
            self.assertEqual(status, 413)
        finally:
            rec.MAX_BODY_BYTES = original

    def test_non_finite_numbers_rejected(self):
        for raw in (b'{"runId":"osu:1:2","session":{"playMs":1e999}}',
                    b'{"runId":"osu:1:2","session":{"playMs":NaN}}',
                    b'{"runId":"osu:1:2","session":{"playMs":Infinity}}'):
            with self.subTest(raw=raw):
                status, _ = self.post(None, raw_body=raw)
                self.assertEqual(status, 400)


class TestSplittingAndMerge(RecorderHTTPBase):
    def test_process_change_splits_even_when_session_started_matches(self):
        _, first = self.post(self.payload(plays=[self.mk_play(0)]))
        first_record = self.read(rec.SESSIONS_DIR / first["file"])

        self.identity = self.run_for(4242, RUN_EPOCH + 3_600_000)  # 同 pid，新创建时间
        _, second = self.post(self.payload(plays=[self.mk_play(9, run_id=self.run_id)]))
        self.assertNotEqual(second["file"], first["file"], "进程身份变了仍写同一文件")

        second_record = self.read(rec.SESSIONS_DIR / second["file"])
        self.assertNotEqual(second_record["runId"], first_record["runId"])
        self.assertEqual(second_record["osuStartedAt"], iso(RUN_EPOCH + 3_600_000))
        self.assertEqual(len(self.sessions_files()), 2)

    def test_same_run_two_pages_different_started_at_share_one_file(self):
        _, a = self.post(self.payload(session_started=RUN_EPOCH, plays=[self.mk_play(0)],
                                      client_id="overlayGame"))
        _, b = self.post(self.payload(session_started=RUN_EPOCH + 777, plays=[self.mk_play(0)],
                                      client_id="obsPage", revision=2))
        self.assertEqual(a["file"], b["file"], "同一次 osu! 运行、不同 startedAt 应写同一文件")
        record = self.read(rec.SESSIONS_DIR / a["file"])
        self.assertEqual(record["playCount"], 1, "同一把成绩被多页面写了两遍")
        self.assertEqual(len(self.sessions_files()), 1)
        self.assertIn("overlayGame", record["clients"])
        self.assertIn("obsPage", record["clients"])

    def test_old_short_snapshot_does_not_erase_saved_plays(self):
        _, first = self.post(self.payload(plays=[self.mk_play(0), self.mk_play(1)], revision=5,
                                          sent_at=RUN_EPOCH + 200_000))
        self.assertEqual(self.read(rec.SESSIONS_DIR / first["file"])["playCount"], 2)
        self.post(self.payload(plays=[self.mk_play(0)], revision=4, sent_at=RUN_EPOCH + 100_000))
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["playCount"], 2, "较旧的短快照把已保存成绩抹掉了")

    def test_late_pp_and_scoreid_fill_in_without_duplicating(self):
        early = self.mk_play(3, scoreId=0, key="", pp=0, fcPp=0, checksum="abc123",
                             createdAt=iso(RUN_EPOCH + 4000))
        _, first = self.post(self.payload(plays=[early]))
        self.assertEqual(self.read(rec.SESSIONS_DIR / first["file"])["plays"][0]["pp"], 0)

        late = self.mk_play(3, scoreId=7777, key="id:7777", pp=123.45, fcPp=200.0,
                            checksum="abc123", createdAt=iso(RUN_EPOCH + 4000))
        self.post(self.payload(plays=[late], revision=2))
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["playCount"], 1, "晚到字段被当成新的一把")
        self.assertEqual(record["plays"][0]["scoreId"], 7777)
        self.assertEqual(record["plays"][0]["pp"], 123.45)

    def test_two_distinct_nonzero_scoreids_never_merge(self):
        a = self.mk_play(0, scoreId=1111, key="id:1111", checksum="aaaa", score=500000,
                         accuracy=99.0, createdAt=iso(RUN_EPOCH + 1000), title="Short A")
        b = self.mk_play(0, scoreId=2222, key="id:2222", checksum="bbbb", score=500000,
                         accuracy=99.0, createdAt=iso(RUN_EPOCH + 1000), title="Short B")
        _, first = self.post(self.payload(plays=[a, b]))
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["playCount"], 2, "两个不同非零 scoreId 被错误合并")

    def test_all_plays_kept_beyond_200(self):
        plays = [self.mk_play(i) for i in range(250)]
        _, first = self.post(self.payload(plays=plays))
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["playCount"], 250, "超过 200 把被截断（档案不得裁剪）")
        self.assertEqual(len(record["plays"]), 250)
        self.assertEqual(len({p["scoreId"] for p in record["plays"]}), 250)

    def test_delayed_old_run_post_routes_to_old_file_not_current(self):
        _, old = self.post(self.payload(plays=[self.mk_play(0)]))          # run A
        old_run_id = self.run_id
        old_file = rec.SESSIONS_DIR / old["file"]

        self.identity = self.run_for(4242, RUN_EPOCH + 7_200_000)          # run B active
        _, new = self.post(self.payload(plays=[self.mk_play(1)]))
        self.assertNotEqual(new["file"], old["file"])

        status, resp = self.post(self.payload(run_id=old_run_id,
                                              plays=[self.mk_play(8, run_id=old_run_id)]))
        self.assertEqual(status, 200)
        self.assertEqual(resp["file"], old["file"])
        self.assertEqual(self.read(old_file)["playCount"], 2)
        self.assertEqual(self.read(rec.SESSIONS_DIR / new["file"])["playCount"], 1)

    def test_restart_merge_reuses_existing_file_without_truncating(self):
        _, first = self.post(self.payload(plays=[self.mk_play(0)]))
        rec.reset_state()   # 模拟服务重启：STATE 清空，但磁盘文件还在
        _, second = self.post(self.payload(plays=[self.mk_play(1)], revision=2))
        self.assertEqual(second["file"], first["file"], "重启后同一次运行应回读同一文件")
        record = self.read(rec.SESSIONS_DIR / second["file"])
        self.assertEqual(record["playCount"], 2, "重启后合并时截断了已有成绩")


    def test_legacy_same_name_file_is_not_overwritten(self):
        # 预先放一个旧格式（无 runId）同名文件，服务必须加序号另存、原文件原样保留
        base = datetime.fromtimestamp(RUN_EPOCH / 1000).strftime("%Y-%m-%d %H-%M-%S")
        legacy = rec.SESSIONS_DIR / f"{base}.json"
        legacy.write_text(json.dumps({"sessionId": 1, "plays": [{"scoreId": 7}]}),
                          encoding="utf-8")
        _, body = self.post(self.payload(plays=[self.mk_play(0)]))
        self.assertNotEqual(body["file"], legacy.name, "覆盖了旧的无 runId 同名文件")
        self.assertTrue(legacy.exists())
        self.assertEqual(json.loads(legacy.read_text(encoding="utf-8"))["sessionId"], 1)
        self.assertTrue(body["file"].endswith("(2).json"), body["file"])
        self.assertEqual(self.read(rec.SESSIONS_DIR / body["file"])["playCount"], 1)


class TestTimingAndAttempts(RecorderHTTPBase):
    def test_overlapping_intervals_union_not_sum(self):
        _, first = self.post(self.payload(intervals=[
            [RUN_EPOCH + 0, RUN_EPOCH + 1000],
            [RUN_EPOCH + 500, RUN_EPOCH + 1500],
        ]))
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["playMs"], 1500, "重叠区间被相加（OBS+游戏叠加双计时）")
        self.assertFalse(record["estimatedLegacyTime"])

    def test_non_overlapping_intervals_sum(self):
        _, first = self.post(self.payload(intervals=[
            [RUN_EPOCH + 0, RUN_EPOCH + 1000],
            [RUN_EPOCH + 2000, RUN_EPOCH + 3000],
        ]))
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["playMs"], 2000, "非重叠区间只取了 max")

    def test_interval_dedup_across_pages(self):
        iv = [[RUN_EPOCH + 0, RUN_EPOCH + 1000]]
        self.post(self.payload(intervals=iv, client_id="overlayGame"))
        _, second = self.post(self.payload(intervals=iv, client_id="obsPage", revision=2))
        record = self.read(rec.SESSIONS_DIR / second["file"])
        self.assertEqual(record["playMs"], 1000, "同一区间被两个页面重复计入")

    def test_compact_legacy_prefixes_without_bridging_a_gap(self):
        _, first = self.post(self.payload(plays=[self.mk_play(0)]))
        path = rec.SESSIONS_DIR / first["file"]
        old = self.read(path)
        old["intervals"] = [[RUN_EPOCH, RUN_EPOCH + n] for n in range(1, 101)]
        rec.write_atomic(path, old)

        incoming = [
            [RUN_EPOCH + 151, RUN_EPOCH + 180],
            [RUN_EPOCH + 100, RUN_EPOCH + 150, self.run_id],
            [RUN_EPOCH + 110, RUN_EPOCH + 120],
            [RUN_EPOCH + 150, RUN_EPOCH + 151, "another-run"],
        ]
        expected = [[RUN_EPOCH, RUN_EPOCH + 150, self.run_id],
                    [RUN_EPOCH + 151, RUN_EPOCH + 180, self.run_id]]
        for snapshot in (incoming, incoming[:1]):
            status, reply = self.post(self.payload(intervals=snapshot))
            self.assertEqual(status, 200)
            self.assertEqual(reply["record"]["intervals"], expected)
            self.assertEqual(reply["record"]["playMs"], 179)
            self.assertEqual(reply["record"]["playCount"], 1)
        self.assertEqual(self.read(path)["intervals"], expected)
        self.assertEqual(self.get("/run")[1]["record"]["intervals"], expected)

    def test_legacy_playms_conservative_max_and_flagged(self):
        self.post(self.payload(play_ms=60000))
        _, second = self.post(self.payload(play_ms=45000, revision=2))
        record = self.read(rec.SESSIONS_DIR / second["file"])
        self.assertEqual(record["playMs"], 60000, "旧协议 playMs 未取保守 max")
        self.assertTrue(record["estimatedLegacyTime"])

    def test_no_blind_add_of_legacy_playms_to_interval_union(self):
        _, first = self.post(self.payload(
            play_ms=60000, intervals=[[RUN_EPOCH + 0, RUN_EPOCH + 1000]]))
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["playMs"], 1000, "旧协议 max 与新协议区间被盲加")
        self.assertFalse(record["estimatedLegacyTime"])

    def test_attempts_cluster_by_checksum_and_time_and_never_regress(self):
        cs = "csDEADBEEF"
        events = [
            {"at": RUN_EPOCH + 0, "checksum": cs, "runId": self.run_id},
            {"at": RUN_EPOCH + 200, "checksum": cs, "runId": self.run_id},   # 同簇
            {"at": RUN_EPOCH + 4000, "checksum": cs, "runId": self.run_id},  # 新簇
        ]
        _, first = self.post(self.payload(attempt_events=events, attempts=0))
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["attempts"], 2, "同 checksum 近邻未聚簇")

        self.post(self.payload(attempt_events=[events[0]], attempts=1, revision=0,
                               sent_at=RUN_EPOCH - 1000))
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["attempts"], 2, "attempts 被旧快照回退")


class TestFilteringAndFinalize(RecorderHTTPBase):
    def test_plays_with_foreign_runid_are_not_attributed(self):
        payload = self.payload(plays=[
            self.mk_play(0),
            self.mk_play(1, run_id="osu:42:999999999"),
        ])
        _, first = self.post(payload)
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["playCount"], 1, "其它 runId 的明细被错误归属")

    def test_legacy_play_unknown_time_not_attributed(self):
        legacy = self.mk_play(0, runId="", key="k|cs00000000|900000|98.000000|123|",
                              checksum="cs00000000", createdAt="")
        _, first = self.post(self.payload(plays=[legacy]))
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["playCount"], 0, "无时间信息的旧成绩被归属到新 run")

    def test_legacy_play_with_recent_createdat_is_attributed(self):
        legacy = self.mk_play(0, runId="", key="k|cs00000000|900000|98.000000|123|keep",
                              checksum="cs00000000", createdAt=iso(RUN_EPOCH + 5000))
        _, first = self.post(self.payload(plays=[legacy]))
        record = self.read(rec.SESSIONS_DIR / first["file"])
        self.assertEqual(record["playCount"], 1, "本 run 开始后的旧成绩应审慎兼容")

    def test_finalize_then_residual_post_keeps_ended_and_completes(self):
        _, first = self.post(self.payload(plays=[self.mk_play(0)]))
        path = rec.SESSIONS_DIR / first["file"]
        run_id = self.run_id
        rec.finalize_run(run_id)
        self.assertIsNotNone(self.read(path)["endedAt"])

        self.identity = None  # type: ignore[assignment]  osu 已退出
        status, resp = self.post(self.payload(
            run_id=run_id, plays=[self.mk_play(1, run_id=run_id)], revision=2,
            intervals=[[RUN_EPOCH + 10, RUN_EPOCH + 1010]]))
        self.assertEqual(status, 200)
        record = self.read(path)
        self.assertIsNotNone(record["endedAt"], "残留 POST 把 endedAt 恢复成了 null")
        self.assertEqual(record["playCount"], 2, "残留 POST 未能幂等补全原 run 明细")
        self.assertEqual(record["playMs"], 1000)

    def test_ended_record_does_not_reopen_ended_at(self):
        _, first = self.post(self.payload(plays=[self.mk_play(0)]))
        path = rec.SESSIONS_DIR / first["file"]
        rec.finalize_run(self.run_id)
        ended = self.read(path)["endedAt"]
        self.post(self.payload(plays=[self.mk_play(1)], revision=2))
        self.assertEqual(self.read(path)["endedAt"], ended)


class TestWatchLoop(RecorderHTTPBase):
    def test_finalized_watcher_sleeps_until_next_recorded_run(self):
        self.post(self.payload())
        rec.finalize_run(self.run_id)
        rec.current_identity = lambda: self.fail("已归档的场次仍在枚举进程")
        rec.watch_once()

        self.identity = self.run_for(7777, RUN_EPOCH + 60_000)
        rec.current_identity = lambda: self.identity
        status, second = self.post(self.payload())
        self.assertEqual(status, 200)
        self.assertFalse(rec.STATE["finalized"])
        self.identity = None
        rec.STATE["last_write"] = 0.0
        rec.watch_once()
        self.assertIsNotNone(self.read(rec.SESSIONS_DIR / second["file"])["endedAt"])

    def test_watch_finalizes_when_osu_exits(self):
        _, first = self.post(self.payload(plays=[self.mk_play(0)]))
        path = rec.SESSIONS_DIR / first["file"]
        rec.STATE["last_write"] = 0.0     # 假装很久没写
        self.identity = None  # type: ignore[assignment]
        rec.watch_once()
        self.assertIsNotNone(self.read(path)["endedAt"])

    def test_watch_detects_fast_process_switch(self):
        _, first = self.post(self.payload(plays=[self.mk_play(0)]))
        old_path = rec.SESSIONS_DIR / first["file"]
        self.identity = self.run_for(4242, RUN_EPOCH + 60_000)
        rec.watch_once()
        self.assertIsNotNone(self.read(old_path)["endedAt"], "快速切进程未收尾旧 run")
        self.assertIsNone(rec.STATE["run"], "切换后 STATE 仍指向旧 run")

    def test_watch_without_any_run_is_noop(self):
        self.identity = None  # type: ignore[assignment]
        rec.watch_once()
        self.assertEqual(self.sessions_files(), [])

    def test_transient_second_osu_process_does_not_split_active_session(self):
        main = rec.record_identity.ProcessIdentity(pid=33504, created_filetime_ms=RUN_FILETIME)
        ghost = rec.record_identity.ProcessIdentity(pid=32912, created_filetime_ms=RUN_FILETIME + 60_000)
        by_pid = {main.pid: main}
        orig_list = rec.record_identity.list_pids
        orig_for_pid = rec.record_identity.identity_for_pid
        try:
            rec.record_identity.list_pids = lambda _exe: list(by_pid.keys())
            rec.record_identity.identity_for_pid = lambda pid: by_pid.get(pid)
            rec.current_identity = _ORIG_CURRENT_IDENTITY

            status, first = self.post(self.payload(run_id=main.run_id, plays=[self.mk_play(0, run_id=main.run_id)]))
            self.assertEqual(status, 200)
            path = rec.SESSIONS_DIR / first["file"]

            # Simulate double-clicking .osz while osu! is running: second osu!.exe spawns briefly
            by_pid[ghost.pid] = ghost
            rec.watch_once()
            self.assertEqual(rec.get_current_run()["runId"], main.run_id)
            self.assertIsNone(self.read(path)["endedAt"], "短暂第二个 osu 进程不应提前结束当前场次")
            self.assertEqual(len(self.sessions_files()), 1)

            # Once main exits, the newer process takes over and old run finalizes
            del by_pid[main.pid]
            rec.watch_once()
            self.assertIsNotNone(self.read(path)["endedAt"])
            self.assertEqual(rec.get_current_run()["runId"], ghost.run_id)
        finally:
            rec.record_identity.list_pids = orig_list
            rec.record_identity.identity_for_pid = orig_for_pid


class TestOriginAndCORS(RecorderHTTPBase):
    def _raw(self, method: str, route: str, *, origin: str | None = None, body: bytes | None = None):
        headers = {}
        if origin is not None:
            headers["Origin"] = origin
        if body is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(f"{self.url}{route}", data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, dict(response.headers.items())
        except urllib.error.HTTPError as error:
            hdrs = dict(error.headers.items())
            error.close()
            return error.code, hdrs

    def test_loopback_origins_allowed_and_echoed(self):
        for origin in ("http://127.0.0.1:24050", "http://localhost:8099", "http://[::1]:24050"):
            with self.subTest(origin=origin):
                code, hdrs = self._raw("OPTIONS", "/session", origin=origin)
                self.assertEqual(code, 204)
                self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), origin)
                self.assertEqual(hdrs.get("Vary"), "Origin")

                code, hdrs = self._raw("GET", "/run", origin=origin)
                self.assertEqual(code, 200)
                self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), origin)

    def test_non_loopback_origins_rejected_without_cors_header(self):
        body = json.dumps(self.payload()).encode()
        for origin in ("https://evil.example", "https://example.org", "http://127.0.0.1.evil.com", "null"):
            for method, route, data in (
                ("OPTIONS", "/session", None),
                ("GET", "/run", None),
                ("POST", "/session", body),
                ("POST", "/__shutdown", b""),
            ):
                with self.subTest(origin=origin, method=method, route=route):
                    code, hdrs = self._raw(method, route, origin=origin, body=data)
                    self.assertEqual(code, 403)
                    self.assertNotIn("Access-Control-Allow-Origin", hdrs)

    def test_no_origin_header_allowed_for_local_tools(self):
        code, hdrs = self._raw("GET", "/health")
        self.assertEqual(code, 200)
        self.assertNotIn("Access-Control-Allow-Origin", hdrs)


if __name__ == "__main__":
    SCRATCH_ROOT.mkdir(parents=True, exist_ok=True)
    unittest.main(verbosity=2)

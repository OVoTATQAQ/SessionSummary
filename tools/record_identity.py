#!/usr/bin/env python3
"""Session Summary —— 进程身份判定（runId 的权威来源）。

本模块只做一件事：用 Win32 API 读某个 exe 进程的 **PID + 精确创建时间**，
拼成 `runId = "osu:<pid>:<creationMs>"`。记录服务用它给每一次 osu! 运行分场，
不依赖网页的 session.startedAt，也不依赖 psutil / PowerShell。

所有 Win32 句柄函数都显式设置 argtypes/restype：ctypes 默认把返回值当 c_int
（32 位），在 64 位进程里会把 HANDLE 截断 —— 这是最常见的“偶尔读不到进程”根因。
"""
from __future__ import annotations

import ctypes
import re
from ctypes import wintypes
from typing import NamedTuple, Optional

# FILETIME(1601) → Unix(1970) 毫秒偏移
EPOCH_OFFSET_MS = 11_644_473_600_000
TH32CS_SNAPPROCESS = 0x00000002
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

RUN_ID_RE = re.compile(r"^osu:(\d+):(\d+)$")


class ProcessIdentity(NamedTuple):
    pid: int
    created_filetime_ms: int          # 1601 起的毫秒（system time，非墙钟）

    @property
    def created_epoch_ms(self) -> int:
        """Unix 纪元毫秒，给 JS 的 Date 用。"""
        return self.created_filetime_ms - EPOCH_OFFSET_MS

    @property
    def run_id(self) -> str:
        return make_run_id(self.pid, self.created_filetime_ms)


def make_run_id(pid: int, created_filetime_ms: int) -> str:
    return f"osu:{int(pid)}:{int(created_filetime_ms)}"


def parse_run_id(value) -> Optional[tuple[int, int]]:
    """解析 runId；非法格式返回 None（用于校验外部传入的 runId）。"""
    if not isinstance(value, str):
        return None
    match = RUN_ID_RE.match(value)
    if not match:
        return None
    return int(match.group(1)), int(match.group(2))


# ----------------------------------------------------------------------- Win32
class PROCESSENTRY32(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", ctypes.c_char * 260),
    ]


def _kernel32():
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    # 显式签名：防止 64 位 HANDLE 被当成 c_int 截断
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32First.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32)]
    kernel32.Process32First.restype = wintypes.BOOL
    kernel32.Process32Next.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32)]
    kernel32.Process32Next.restype = wintypes.BOOL
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.GetProcessTimes.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
    ]
    kernel32.GetProcessTimes.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    return kernel32


def _filetime_ms(creation: wintypes.FILETIME) -> int:
    ticks = (creation.dwHighDateTime << 32) | creation.dwLowDateTime
    return ticks // 10_000


def identity_for_pid(pid: int) -> Optional[ProcessIdentity]:
    """读取指定 PID 的创建时间；失败返回 None。"""
    kernel32 = _kernel32()
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        return None
    try:
        creation = wintypes.FILETIME()
        exit_time = wintypes.FILETIME()
        kernel_time = wintypes.FILETIME()
        user_time = wintypes.FILETIME()
        ok = kernel32.GetProcessTimes(
            handle, ctypes.byref(creation), ctypes.byref(exit_time),
            ctypes.byref(kernel_time), ctypes.byref(user_time),
        )
        if not ok:
            return None
        return ProcessIdentity(pid=int(pid), created_filetime_ms=_filetime_ms(creation))
    finally:
        kernel32.CloseHandle(handle)


def list_pids(exe_name: str) -> list[int]:
    """枚举同名进程的全部 PID（可能有多个实例）。"""
    kernel32 = _kernel32()
    snapshot = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snapshot or snapshot == INVALID_HANDLE_VALUE:
        return []
    pids: list[int] = []
    target = exe_name.lower()
    entry = PROCESSENTRY32()
    entry.dwSize = ctypes.sizeof(PROCESSENTRY32)
    try:
        ok = kernel32.Process32First(snapshot, ctypes.byref(entry))
        while ok:
            name = entry.szExeFile.decode("mbcs", "replace")
            if name.lower() == target:
                pids.append(int(entry.th32ProcessID))
            ok = kernel32.Process32Next(snapshot, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snapshot)
    return pids


def find_process_identity(
    exe_name: str,
    prefer_run_id: Optional[str] = None,
) -> Optional[ProcessIdentity]:
    """返回最合理的同名进程身份；没在跑返回 None。

    如果传入 prefer_run_id 且该 PID+创建时间仍在运行，则继续沿用它——避免打谱途中
    双击 .osz 或误触启动器时短暂冒出的第二个 osu!.exe 把当前场次提前切掉。
    否则在多个实例并存时取创建时间最新的（进程刚重启时短暂并存，新的才是当前那一次）。
    """
    identities = [ident for pid in list_pids(exe_name)
                  if (ident := identity_for_pid(pid)) is not None]
    if not identities:
        return None
    if prefer_run_id:
        for ident in identities:
            if ident.run_id == prefer_run_id:
                return ident
    return max(identities, key=lambda item: item.created_filetime_ms)

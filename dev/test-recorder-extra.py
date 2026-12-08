#!/usr/bin/env python3
"""Additional integration regressions; reuse the isolated HTTP harness only."""
import importlib.util
from pathlib import Path
import sys
import unittest
spec=importlib.util.spec_from_file_location('recorder_test_harness',Path(__file__).with_name('test-recorder.py'))
h=importlib.util.module_from_spec(spec);sys.modules[spec.name]=h;spec.loader.exec_module(h)
h.SCRATCH_ROOT.mkdir(parents=True,exist_ok=True)
class TestLatestResult(h.RecorderHTTPBase):
    def test_latest_nonzero_correction_wins_and_old_snapshot_cannot_regress(self):
        old=self.mk_play(0,pp=100,grade='A',updatedAt=h.RUN_EPOCH+2000)
        status,first=self.post(self.payload(plays=[old]));self.assertEqual(status,200)
        latest={**old,'updatedAt':h.RUN_EPOCH+2150,'pp':80,'grade':'S','accuracy':99}
        self.assertEqual(self.post(self.payload(plays=[latest]))[0],200)
        self.assertEqual(self.post(self.payload(plays=[old]))[0],200)
        record=self.read(h.rec.SESSIONS_DIR/first['file'])
        self.assertEqual(record['playCount'],1)
        self.assertEqual(record['plays'][0]['pp'],80)
        self.assertEqual(record['plays'][0]['grade'],'S')
        self.assertEqual(record['plays'][0]['accuracy'],99)
        self.assertEqual(record['ppTotal'],80)
        self.assertEqual(record['plays'][0]['at'],old['at'])
if __name__=='__main__':unittest.main(verbosity=2)

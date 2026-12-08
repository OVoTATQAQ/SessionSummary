#!/usr/bin/env python3
"""Real Chrome + production JS + real isolated recorder HTTP integration.
Only upstream game data/process transitions are fixtures. No production POSTs.
"""
from __future__ import annotations
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

BASE = Path(__file__).resolve().parent.parent
SCRATCH = Path(tempfile.gettempdir()) / 'session-browser-tests'

def main():
    SCRATCH.mkdir(parents=True,exist_ok=True)
    artifacts = Path(tempfile.mkdtemp(prefix='results-', dir=SCRATCH))
    temp = Path(tempfile.mkdtemp(prefix='browser-',dir=SCRATCH))
    spec = importlib.util.spec_from_file_location('recorder_browser_test', BASE/'tools'/'session-recorder.py')
    rec = importlib.util.module_from_spec(spec)
    sys.modules[spec.name]=rec
    spec.loader.exec_module(rec)
    rec._apply_paths(temp/'sessions')
    rec.reset_state()
    epoch = int(time.time()*1000)
    state = {'identity':rec.record_identity.ProcessIdentity(424242,epoch-1000+rec.record_identity.EPOCH_OFFSET_MS),'failPosts':False,'posts':0}
    rec.current_identity=lambda:state['identity']
    rec.log=lambda *args:None
    class FixtureHandler(rec.Handler):
        def do_GET(self):
            if self.path=='/fixture':
                with rec.LOCK:
                    files=sorted(p for p in rec.SESSIONS_DIR.glob('*.json') if p.name!='index.json')
                    self._json(200,{'ok':True,'run':rec.get_current_run(),'files':[p.name for p in files], 'records':[json.loads(p.read_text(encoding='utf-8')) for p in files], 'posts':state['posts']})
            else:super().do_GET()
        def do_POST(self):
            if self.path=='/fixture':
                values=self._read_json()
                if 'failPosts' in values:state['failPosts']=bool(values['failPosts'])
                if 'newRunEpoch' in values:state['identity']=rec.record_identity.ProcessIdentity(424243,int(values['newRunEpoch'])+rec.record_identity.EPOCH_OFFSET_MS)
                self._json(200,{'ok':True})
            elif self.path=='/session':
                state['posts']+=1
                if state['failPosts']:
                    self._read_json();self._json(500,{'ok':False,'error':'injected HTTP fault'})
                else:super().do_POST()
            else:super().do_POST()
    recorder=rec.RecorderServer(('127.0.0.1',0),FixtureHandler)
    assert recorder.server_port!=8788
    recorder_url=f'http://127.0.0.1:{recorder.server_port}'
    class StaticHandler(SimpleHTTPRequestHandler):
        def __init__(self,*args,**kwargs):super().__init__(*args,directory=str(BASE),**kwargs)
        def log_message(self,*args):pass
        def do_GET(self):
            if self.path.split('?')[0] in ('/','/index.html'):
                content=(BASE/'index.html').read_text(encoding='utf-8')
                config=json.dumps({'clock':epoch,'recorderUrl':recorder_url})
                insert='<script>window.__fixtureConfig='+config+';</script><script src="/dev/browser-fixture-bootstrap.js"></script>'
                content=content.replace('<script src="./main.js"',insert+'<script src="./main.js"')
                body=content.encode('utf-8');self.send_response(200);self.send_header('Content-Type','text/html; charset=utf-8');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
            elif self.path=='/favicon.ico':self.send_response(204);self.end_headers()
            else:super().do_GET()
    static=ThreadingHTTPServer(('127.0.0.1',0),StaticHandler)
    assert static.server_port!=24050
    servers=[recorder,static]
    threads=[]
    for server in servers:
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start();threads.append(thread)
    chrome=Path('C:/Program Files/Google/Chrome/Application/chrome.exe')
    profile=temp/'profile';profile.mkdir()
    browser=None
    with (artifacts/'chrome.log').open('w',encoding='utf-8') as log:
        try:
            browser=subprocess.Popen([str(chrome),'--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0',f'--user-data-dir={profile}','about:blank'],stdout=log,stderr=log)
            port_file=profile/'DevToolsActivePort'
            deadline=time.monotonic()+20
            while time.monotonic()<deadline:
                if port_file.exists() and len(port_file.read_text().splitlines())>=2:break
                if browser.poll() is not None:raise RuntimeError('Chrome exited before readiness')
                time.sleep(.05)
            if not port_file.exists():raise RuntimeError('Chrome DevTools not ready')
            port=int(port_file.read_text().splitlines()[0])
            command=['node',str(BASE/'dev'/'test-browser-driver.mjs'),f'http://127.0.0.1:{port}',f'http://127.0.0.1:{static.server_port}/',recorder_url,str(artifacts)]
            result=subprocess.run(command,capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=120)
            (artifacts/'browser-output.txt').write_text(result.stdout+'\n'+result.stderr,encoding='utf-8')
            print(result.stdout,flush=True)
            if result.stderr:print(result.stderr,file=sys.stderr)
            if rec.SESSIONS_DIR.exists():
                archived=artifacts/'isolated-browser-records'
                shutil.copytree(rec.SESSIONS_DIR,archived)
                for p in archived.glob('*.json'):
                    if p.name=='index.json':continue
                    r=json.loads(p.read_text(encoding='utf-8'))
                    assert r['playCount']==len(r['plays'])
                    intervals = r['intervals']
                    assert all(left[1] < right[0] for left, right in zip(intervals, intervals[1:]))
                    assert r['playMs'] == sum(end - start for start, end, _ in intervals)
                print('Disk read-back verified: '+str(archived),flush=True)
            return result.returncode
        finally:
            if browser:
                browser.terminate()
                try:browser.wait(timeout=10)
                except subprocess.TimeoutExpired:browser.kill();browser.wait(timeout=5)
            for server in servers:server.shutdown();server.server_close()
            for thread in threads:thread.join(timeout=2)
            shutil.rmtree(temp,ignore_errors=True)
if __name__=='__main__':sys.exit(main())

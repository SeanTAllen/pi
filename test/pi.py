import json
import os
import queue
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class Model(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        response = queue.Queue()
        self.server.requests.put((body, response))
        reply = response.get(timeout=15)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if isinstance(reply, list):
            calls = [{"index": i, "type": "function", "id": name + "_" + str(i),
                      "function": {"name": name, "arguments": json.dumps(args)}}
                     for i, (name, args) in enumerate(reply)]
            delta = {"role": "assistant", "tool_calls": calls}
            reason = "tool_calls"
        else:
            delta = {"role": "assistant", "content": reply}
            reason = "length" if reply == "truncated" else "stop"
        for part, finish in [(delta, None), ({}, reason)]:
            event = {"id": "test", "object": "chat.completion.chunk", "model": body["model"],
                     "choices": [{"index": 0, "delta": part, "finish_reason": finish}]}
            self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")

    def log_message(self, *args):
        pass


def toolnames(request):
    return {tool['function']['name'] for tool in request.get('tools', [])}


def run(root, server):
    home = Path(root)
    agent = home / 'agent'
    agent.mkdir()
    env = dict(HOME=root, PATH=os.environ['PATH'], PI_CODING_AGENT_DIR=str(agent))
    provider = {"baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
                "api": "openai-completions", "apiKey": "fixture",
                "models": [{"id": name} for name in ("parent", "worker")]}
    (agent / 'models.json').write_text(json.dumps({"providers": {"test": provider}}))
    package = Path(__file__).resolve().parents[1]
    subprocess.run(['pi','install',str(package)],cwd=root,env=env,check=True)
    pi = subprocess.Popen(['pi','--mode','rpc','--model','test/parent'],env=env,cwd=root,
                          stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
    log = []
    def read():
        for line in pi.stdout:
            event = json.loads(line)
            log.append(event)
            if event['type'] == 'extension_error':
                print(line[:500], flush=True)
    threading.Thread(target=read,daemon=True).start()

    def send(**args):
        print(json.dumps(args),file=pi.stdin,flush=True)

    def request():
        try:
            return server.requests.get(timeout=10)
        except queue.Empty:
            raise AssertionError(str(log[-2:])[:1000])

    try:
        send(type='prompt',message='parent marker')
        first, reply = request()
        assert {'tasks','background','subagent','zulip'} <= toolnames(first), toolnames(first)
        reply.put([('zulip',dict(action='status'))])
        parent, reply = request()
        assert json.loads(parent['messages'][-1]['content']) == {'state': 'Not registered'}
        reply.put([('subagent',dict(assignment='fresh job',tools=['read'],model='test/worker')),
                   ('subagent',dict(assignment='fork job',tools=[],history='fork')),
                   ('background',dict(command='printf shell-output; exit 3'))])
        children = {}
        assignments = {}
        for _ in range(3):
            body, answer = request()
            messages = body['messages']
            tail = json.dumps(messages[-1])
            if messages[-1]['role'] == 'tool':
                assert len([m for m in messages if m['role']=='tool']) == 4
                for item in messages[-3:]:
                    if item['role'] == 'tool':
                        task = json.loads(item['content'])
                        assignments[task['label']] = task['id']
                answer.put('parent continues')
            elif 'fresh job' in tail:
                assert 'parent marker' not in str(messages)
                assert body['model'] == 'worker' and toolnames(body)=={'read'}, toolnames(body)
                children['fresh']=answer
            else:
                assert 'fork job' in tail and 'parent marker' in str(messages), tail
                assert not toolnames(body)
                calls = [c['function']['name'] for m in messages for c in m.get('tool_calls', [])]
                assert calls == ['zulip'], calls
                assert [m['content'] for m in messages if m['role']=='tool'] == ['Parent Zulip session']
                children['fork']=answer
        children['fork'].put('fork report')
        children['fresh'].put('truncated')
        outcomes={}
        for _ in range(3):
            body, answer = request()
            outcome = json.loads(body['messages'][-1]['content'][0]['text'])
            assert assignments[outcome['label']] == outcome['id']
            outcomes[outcome['label']] = outcome
            answer.put('received')
        assert outcomes['fork job']['output'] == 'fork report'
        assert outcomes['fork job']['state'] == 'completed'
        assert outcomes['fresh job']['state'] == 'failed'
        command = outcomes['printf shell-output; exit 3']
        assert command['exitCode'] == 3 and command['output'] == 'shell-output'
        print('PASS Pi package, parallel children, model, history, tools and three completion turns')
    finally:
        pi.stdin.close()
        try:
            pi.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pi.kill()
            pi.wait()
            raise


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(('127.0.0.1',0),Model) as server:
        server.requests = queue.Queue()
        threading.Thread(target=server.serve_forever,daemon=True).start()
        run(directory, server)

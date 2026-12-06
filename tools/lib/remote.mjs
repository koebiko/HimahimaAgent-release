import fs from 'node:fs';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function shellQuote(value) { return `'${String(value).replaceAll("'", "'\\''")}'`; }
const workerPath = fileURLToPath(new URL('./worker.mjs', import.meta.url));
export const WORKER = fs.readFileSync(workerPath, 'utf8');

// Stream committed sources through stdin: never put bundle contents in argv.
export async function publishBundle(config, commit, file) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('invalid commit');
  const destination = `${config.root}/sources/${commit}.bundle`;
  const temporary = `${destination}.${process.pid}.tmp`;
  const command = `umask 077; mkdir -p ${shellQuote(config.root + '/sources')} && cat > ${shellQuote(temporary)} && mv ${shellQuote(temporary)} ${shellQuote(destination)}`;
  const child = nodeSpawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', config.host, command], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-65536); });
  await new Promise((resolve, reject) => {
    const input = fs.createReadStream(file);
    input.on('error', reject);
    child.on('error', reject);
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`bundle upload failed: ${stderr}`)));
    input.pipe(child.stdin);
  });
  return destination;
}

export function buildBootstrap() { return String.raw`#!/usr/bin/env bash
set -eu
umask 077
action="$1"; root="$2"; id="$3"; payload="$4"; worker="$5"
case "$id" in (*[!a-f0-9]*|'') exit 64;; esac
mkdir -p "$root/requests"
dir="$root/requests/$id"
if [ "$action" = status ]; then
  if [ ! -f "$dir/receipt.json" ]; then printf '{"id":"%s","deployment":"unknown"}\n' "$id"; exit 0; fi
  node -e 'const fs=require("fs"),p=process.argv[1],r=JSON.parse(fs.readFileSync(p));if(["running"].includes(r.deployment)||r.execution==="running"){if(Number.isInteger(r.supervisorPid)){try{process.kill(r.supervisorPid,0)}catch(e){if(e.code==="ESRCH"){if(r.deployment==="running")r.deployment="failed";r.execution="interrupted";r.error="supervisor_process_missing";const t=p+"."+process.pid+".tmp";fs.writeFileSync(t,JSON.stringify(r),{mode:0o600});fs.renameSync(t,p)}}}}const raw=r.runDir&&fs.existsSync(r.runDir+"/state.json")?JSON.parse(fs.readFileSync(r.runDir+"/state.json")):null,s=raw?{name:raw.name,commit:raw.commit,status:raw.status,total:raw.jobs?.length,completed:raw.jobs?.filter(x=>x.status==="completed").length,pending:raw.jobs?.filter(x=>x.status==="pending").length,succeeded:raw.jobs?.filter(x=>x.outcome==="success").length,failed:raw.jobs?.filter(x=>x.outcome&&x.outcome!=="success").length,error:raw.error,jobs:raw.jobs?.map(x=>({id:x.id,status:x.status,outcome:x.outcome,server:x.server}))}:null;console.log(JSON.stringify({...r,state:s}))' "$dir/receipt.json"
  exit 0
fi
if [ "$action" = logs ]; then
  node -e '
const fs=require("fs"),z=require("zlib"),path=require("path"),readline=require("readline");
const [root,id,spec]=process.argv.slice(1);
const {lines=200,file,match}=JSON.parse(spec||"{}");
const filePath=file||path.join(root,"requests",id,"worker.log");
if(file&&(!file.startsWith(root+"/runs/"+id+"/")||file.includes(".."))){console.log(JSON.stringify({error:"invalid_path"}));process.exit(0);}
if(!fs.existsSync(filePath)){console.log(JSON.stringify({error:"missing_file"}));process.exit(0);}
const limit=Math.max(1,Math.min(2000,Number(lines)||200));
const ring=new Array(limit);let seen=0,done=false;
const emit=()=>{if(done)return;done=true;const count=Math.min(seen,limit),out=[];for(let i=seen-count;i<seen;i++)out.push(ring[i%limit]);console.log(JSON.stringify({log:out.join("\n")}));};
const fail=()=>{if(done)return;done=true;console.log(JSON.stringify({error:"unreadable_file"}));};
const input=fs.createReadStream(filePath);
const stream=filePath.endsWith(".gz")?input.pipe(z.createGunzip()):input;
const reader=readline.createInterface({input:stream,crlfDelay:Infinity});
reader.on("line",line=>{if(match&&!line.includes(match))return;ring[seen%limit]=line;seen++;});
reader.on("close",emit);
input.on("error",fail);
stream.on("error",fail);
' "$root" "$id" "$payload"
  exit 0
fi
if [ "$action" = summarize ]; then
  case "$payload" in
    "$root"/runs/"$id"/*) ;;
    *) printf '{"error":"invalid_path_prefix"}\n'; exit 64;;
  esac
  case "$payload" in *..*) printf '{"error":"invalid_path_dotdot"}\n'; exit 64;; esac
  [ -f "$payload" ] || { printf '{"error":"missing_file"}\n'; exit 66; }
  node -e '
const fs=require("fs"),z=require("zlib"),p=process.argv[1];
let b=fs.readFileSync(p); if(p.endsWith(".gz"))b=z.gunzipSync(b);
const trim=(v,d)=>{
  if(d>4)return "[depth]";
  if(typeof v==="string")return v.length>4000?v.slice(0,4000)+"…[truncated]":v;
  if(Array.isArray(v)){const t=v.slice(-3).map(x=>trim(x,d+1));return v.length>3?{length:v.length,last:t}:t;}
  if(v&&typeof v==="object"){const o={};for(const[k,x]of Object.entries(v))o[k]=trim(x,d+1);return o;}
  return v;
};
const o=trim(JSON.parse(b.toString("utf8")),0);
console.log(JSON.stringify({summary:JSON.stringify(o).slice(0,150000)}));
' "$payload"
  exit 0
fi
if [ "$action" = read ]; then
  case "$payload" in
    "$root"/runs/"$id"/*) ;;
    *) printf '{"error":"invalid_path_prefix"}\n'; exit 64;;
  esac
  case "$payload" in *..*) printf '{"error":"invalid_path_dotdot"}\n'; exit 64;; esac
  [ -f "$payload" ] || { printf '{"error":"missing_file"}\n'; exit 66; }
  node -e '
const fs=require("fs"),z=require("zlib"),p=process.argv[1];
const limit=400000;const chunks=[];let size=0,done=false;
const emit=()=>{if(done)return;done=true;console.log(JSON.stringify({content:Buffer.concat(chunks).subarray(0,limit).toString("utf8")}));};
const input=fs.createReadStream(p);
const stream=p.endsWith(".gz")?input.pipe(z.createGunzip()):input;
stream.on("data",chunk=>{if(done)return;const slice=chunk.subarray(0,limit-size);chunks.push(slice);size+=slice.length;if(size>=limit){emit();stream.destroy();input.destroy();}});
stream.on("end",emit);
input.on("error",()=>{if(!done){done=true;console.log(JSON.stringify({error:"unreadable_file"}));}});
stream.on("error",()=>{if(!done){done=true;console.log(JSON.stringify({error:"unreadable_file"}));}});
' "$payload"
  exit 0
fi
if [ "$action" = run ]; then
  if [ -f "$dir/receipt.json" ]; then cat "$dir/receipt.json"; exit 0; fi
  mkdir "$dir" 2>/dev/null || { for i in $(seq 1 60); do [ -f "$dir/receipt.json" ] && { cat "$dir/receipt.json"; exit 0; }; sleep 1; done; exit 75; }
  printf '%s' "$payload" | base64 -d > "$dir/request.json"
  node -e 'const fs=require("fs"),r=JSON.parse(fs.readFileSync(process.argv[1]));fs.writeFileSync(process.argv[2],JSON.stringify(r.spec),{mode:0o600})' "$dir/request.json" "$dir/spec.json"
  printf '{"id":"%s","deployment":"pending","execution":"pending"}\n' "$id" > "$dir/receipt.json.tmp"
  chmod 600 "$dir/receipt.json.tmp"
  printf '%s' "$worker" | base64 -d > "$dir/worker.mjs"
  chmod 600 "$dir/request.json" "$dir/spec.json" "$dir/worker.mjs"
  mv "$dir/receipt.json.tmp" "$dir/receipt.json"
  nohup node "$dir/worker.mjs" "$dir" run > "$dir/worker.log" 2>&1 < /dev/null &
  for i in $(seq 1 3); do [ "$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).deployment' "$dir/receipt.json")" != pending ] && break; sleep 1; done
  cat "$dir/receipt.json"
  exit 0
fi
if [ "$action" = resume ]; then
  resume_mode=$(node -e 'const fs=require("fs"),r=JSON.parse(fs.readFileSync(process.argv[1]));if(r.deployment==="busy"&&r.execution==="pending"){console.log("run");process.exit(0)}if(r.deployment!=="completed"||!["failed","interrupted"].includes(r.execution))process.exit(3);const s=JSON.parse(fs.readFileSync(r.runDir+"/state.json"));const resumable=j=>j.status==="pending"||j.status==="blocked"||(j.status==="running"&&j.checkpoint);if(!Array.isArray(s.jobs)||s.jobs.some(j=>j.status==="running"&&!j.checkpoint)||!(s.status==="blocked"||s.jobs.some(resumable)))process.exit(4);console.log("resume")' "$dir/receipt.json")
  nohup node "$dir/worker.mjs" "$dir" "$resume_mode" >> "$dir/worker.log" 2>&1 < /dev/null &
  supervisor_pid=$!
  for i in $(seq 1 3); do
    node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));process.exit(r.supervisorPid===Number(process.argv[2])||r.deployment==="busy"?0:1)' "$dir/receipt.json" "$supervisor_pid" && break
    sleep 1
  done
  cat "$dir/receipt.json"
fi
` }

export async function callRemote(config, action, id, payload, { spawn = nodeSpawn } = {}) {
  const payloadArg = payload || '';
  const workerArg = Buffer.from(WORKER).toString('base64');
  const header = `set -- "$@" ${shellQuote(payloadArg)} ${shellQuote(workerArg)}\n`;
  const remoteCommand = ['bash', '-s', '--', action, config.root, id].map(shellQuote).join(' ');
  const child = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', config.host, remoteCommand], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { if (stdout.length < 1024 * 1024) stdout += chunk; });
  child.stderr.on('data', chunk => { if (stderr.length < 65536) stderr += chunk; });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`ssh exited ${code}: ${stderr.trim()}`)));
    child.stdin.once('error', error => { if (error.code !== 'EPIPE') reject(error); });
  });
  child.stdin.end(header + buildBootstrap());
  await exited;
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

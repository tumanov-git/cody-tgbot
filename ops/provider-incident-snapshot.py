"""Read-only, bounded production evidence. Sent to cody-product via SSH stdin."""
import datetime
import json
import re
import sqlite3
import subprocess

now = datetime.datetime.now(datetime.timezone.utc)
def iso(d):
    return d.isoformat(timespec='milliseconds').replace('+00:00', 'Z')
cutoff = iso(now - datetime.timedelta(minutes=30))
window = iso(now - datetime.timedelta(minutes=10))
settled = iso(now - datetime.timedelta(seconds=5))
def decode(value):
    for _ in range(4):
        if not isinstance(value, str):
            break
        try:
            value = json.loads(value)
        except (ValueError, TypeError):
            break
    return value if isinstance(value, dict) else {}
def safe(value):
    value = str(value or '')
    value = re.sub(r'(?i)(bearer\s+|(?:api[_-]?key|token|authorization)\s*[:=]\s*)[^\s,;]+', r'\1[redacted]', value)
    value = re.sub(r'\bsk-[A-Za-z0-9_-]+', '[redacted]', value)
    return value[:600]
provider_pattern = re.compile(r'\b(?:500|502|503|504)\b|currently experiencing high demand|no_available_channel|platform_busy|service.?unavailable|internal.?server.?error|fetch failed|ETIMEDOUT', re.I)
db = sqlite3.connect('file:/srv/cody/control/product-accounts.db?mode=ro', uri=True, timeout=5)
db.row_factory = sqlite3.Row
db.execute('PRAGMA query_only=ON')
errors = {}
for row in db.execute("SELECT task_id, message, details_json, last_seen_at FROM operational_errors WHERE component='codex-task' AND code IN ('prompt_failed','recovery_failed') AND last_seen_at>=? ORDER BY last_seen_at", (cutoff,)):
    detail = decode(row['details_json'])
    errors[row['task_id']] = dict(message=safe(row['message']), model=detail.get('model'), providerFailure=bool(provider_pattern.search(row['message'])))
with open('/srv/cody/users/.cody-tgbot/beta-metrics.json', encoding='utf-8') as f:
    metrics = json.load(f)['tasks']
# A recovered/repeated task id has one final outcome: the latest completed attempt.
tasks = {}
for task in metrics:
    at = task.get('finishedAt', '')
    if not cutoff <= at <= settled:
        continue
    err = errors.get(task['id'], {})
    tasks[task['id']] = dict(id=task['id'], at=at, model=task.get('model') or err.get('model') or 'unknown', status=task['status'], userId=task['userId'], providerFailure=err.get('providerFailure', False), error=err.get('message'))
models = {}
for row in db.execute('SELECT model,status,count(*) count,max(occurred_at) last FROM model_latency_samples WHERE occurred_at>=? AND occurred_at<=? GROUP BY model,status', (window, iso(now))):
    model = models.setdefault(row['model'], dict(http=[], lastSuccess=None, errors=[]))
    model['http'].append({k:row[k] for k in ['status','count','last']})
for model, evidence in models.items():
    success = db.execute('SELECT max(occurred_at) FROM model_latency_samples WHERE model=? AND status BETWEEN 200 AND 299', (model,)).fetchone()[0]
    evidence['lastSuccess'] = success
    for row in db.execute("SELECT message,details_json,last_seen_at FROM operational_errors WHERE component='model-provider' AND last_seen_at>=? ORDER BY last_seen_at DESC LIMIT 60", (window,)):
        details = decode(row['details_json'])
        if details.get('model') != model:
            continue
        err = decode(decode(details.get('response')).get('error'))
        sample = dict(at=row['last_seen_at'], code=safe(err.get('code') or err.get('type') or row['message']), message=safe(err.get('message') or row['message']), reason=safe(err.get('reason')))
        if not any(x['code'] == sample['code'] for x in evidence['errors']):
            evidence['errors'].append(sample)
        if len(evidence['errors']) >= 3:
            break
machine = db.execute('SELECT occurred_at,cpu_percent,load_1,memory_used_bytes,memory_total_bytes,disk_used_bytes,disk_total_bytes FROM system_metric_snapshots ORDER BY id DESC LIMIT 1').fetchone()
services = {}
for unit in ['cody-control', 'cody-model-proxy', 'cody-alerts']:
    result = subprocess.run(['systemctl','is-active',unit], capture_output=True,text=True,timeout=3)
    services[unit] = result.stdout.strip()
print(json.dumps(dict(capturedAt=iso(now),windowStart=window,tasks=sorted(tasks.values(),key=lambda t:(t['at'],t['id'])),models=models,server=dict(machine) if machine else None,services=services),ensure_ascii=False))

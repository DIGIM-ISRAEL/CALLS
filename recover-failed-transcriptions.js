// recover-failed-transcriptions.js — re-runs computer (Maskyoo) calls whose analysis failed.
// 2026-11-30: OpenAI credits ran out on 2026-11-25 ~18:08. Every computer call since then stopped
// at "Transcription failed": no transcript, call_status stuck on "בוצעה שיחה" (lead hidden from the
// rep tables) and no dial_log row. This script rebuilds each such call from the donation-server log,
// re-downloads its recording from Maskyoo (WITHOUT re-uploading it to Airtable — "Num rec" counts
// recordings) and runs donation-analyzer.js on it, oldest first.
//   - latest call of a lead (Airtable UUID = this call and status still "בוצעה שיחה"): full pipeline —
//     transcript + analysis to the lead, answer-checker status, follow-up cleanup, dial_log row.
//   - an older call of a lead dialed again later: transcript history + dial_log row only.
// A call already in dial_log is skipped, so the script can be re-run safely.
// Usage: node recover-failed-transcriptions.js <donation-server-out.log> <from "YYYY-MM-DD HH:MM"> [--dry]
const fs = require('fs');
const https = require('https');
const { spawn } = require('child_process');
const { readSecret, airtableConfig: serverAirtableConfig } = require('./server-secrets');

const MASKYOO_API_KEY = readSecret('MASKYOO_API_KEY', '.maskyoo-key');
const RECORDINGS_DIR = '/var/calls-dialer/recordings';
const [logPath, fromArg] = process.argv.slice(2);
const DRY = process.argv.includes('--dry');
const PROGRESS = '/root/recover-failed-transcriptions.progress.json';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function parseLog(text) {
    const calls = {};          // uuid -> call
    const reqByRecord = {};    // recordId -> { phone, myUser, by }
    let current = null;        // job being downloaded: { uuid, recordId }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        let m;
        if ((m = l.match(/record=(rec\w{14}) phone=(\d+) myUser=(\d+) by=(\S+)/))) {
            reqByRecord[m[1]] = { phone: m[2], myUser: m[3], by: m[4] };
        } else if ((m = l.match(/Call ended — UUID: ([\d.]+) \| Duration: (\d+)s/))) {
            calls[m[1]] = calls[m[1]] || { uuid: m[1] };
            calls[m[1]].duration = +m[2];
        } else if ((m = l.match(/Job Data: UUID=([\d.]+), Record=(rec\w{14})/))) {
            current = { uuid: m[1], recordId: m[2] };
            const c = calls[m[1]] = calls[m[1]] || { uuid: m[1] };
            c.recordId = m[2];
            const r = reqByRecord[m[2]];
            if (r) { c.donorPhone = r.phone; c.repPhone = r.myUser; c.repEmail = r.by; }
        } else if ((m = l.match(/⏰ Call ended: (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \(Israeli time\)/)) && current) {
            calls[current.uuid].endCall = m[1];
        } else if ((m = l.match(/🆔 UUID: ([\d.]+)$/)) && lines[i + 2]) {
            const f = lines[i + 2].match(/📁 File: (recording_[\d_-]+\.mp3)/);
            const r = lines[i + 1].match(/📋 Record: (rec\w{14})/);
            if (f && r) { const c = calls[m[1]] = calls[m[1]] || { uuid: m[1] }; c.filename = f[1]; c.recordId = c.recordId || r[1]; }
        } else if ((m = l.match(/Processing donation analysis for UUID: ([\d.]+)/))) {
            calls[m[1]] = calls[m[1]] || { uuid: m[1] };
            calls[m[1]].analyzed = true;
        }
    }
    return Object.values(calls).filter(c => c.recordId && c.filename && c.endCall && c.analyzed);
}

function airtableRecords(ids, cfg) {
    const out = {};
    const chunks = [];
    for (let i = 0; i < ids.length; i += 40) chunks.push(ids.slice(i, i + 40));
    return chunks.reduce((p, chunk) => p.then(() => new Promise((resolve) => {
        const formula = encodeURIComponent(`OR(${chunk.map(id => `RECORD_ID()="${id}"`).join(',')})`);
        const path = `/v0/${cfg.baseId}/${cfg.tableId}?filterByFormula=${formula}&fields[]=UUID&fields[]=call_status&fields[]=call_time&pageSize=100`;
        https.get({ hostname: 'api.airtable.com', path, headers: { Authorization: `Bearer ${cfg.apiKey}` } }, (res) => {
            let d = ''; res.on('data', c => d += c); res.on('end', () => {
                try { (JSON.parse(d).records || []).forEach(r => { out[r.id] = r.fields; }); } catch (_) {}
                setTimeout(resolve, 250);
            });
        }).on('error', () => resolve());
    })), Promise.resolve()).then(() => out);
}

function downloadRecording(uuid) {
    return new Promise((resolve) => {
        const postData = new URLSearchParams({ service: 'get_record_by_call_uuid', call_uuid: uuid, type: 'mp3', format: 'json' }).toString();
        const req = https.request({
            hostname: 'app.maskyoo.co.il', port: 443, path: '/issa_153/api/', method: 'POST',
            headers: { Authorization: `Bearer ${MASKYOO_API_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(postData), 'User-Agent': 'Recording-Recovery/1.0' },
            timeout: 120000,
        }, (res) => {
            const chunks = []; res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                // Maskyoo answers errors with a small JSON body instead of audio.
                if (res.statusCode !== 200 || buf.length < 2000 || buf.slice(0, 1).toString() === '{') {
                    return resolve({ ok: false, error: `HTTP ${res.statusCode} ${buf.slice(0, 120).toString()}` });
                }
                resolve({ ok: true, buf });
            });
        });
        req.on('error', e => resolve({ ok: false, error: e.message }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
        req.write(postData); req.end();
    });
}

function runAnalyzer(job) {
    return new Promise((resolve) => {
        const child = spawn('node', ['donation-analyzer.js'], { cwd: '/var/calls-dialer', stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { out += d; });
        const t = setTimeout(() => { try { child.kill(); } catch (_) {} }, 6 * 60 * 1000);
        child.on('close', code => { clearTimeout(t); resolve({ code, out }); });
        child.stdin.write(JSON.stringify(job)); child.stdin.end();
    });
}

function loggedUuids() {
    return new Promise((resolve) => {
        const p = spawn('sudo', ['-u', 'postgres', 'psql', 'digim', '-At', '-c',
            "select maskyoo_uuid from dial_log where maskyoo_uuid is not null and started_at > now() - interval '30 days'"]);
        let d = ''; p.stdout.on('data', c => d += c);
        p.on('close', () => resolve(new Set(d.split('\n').map(s => s.trim()).filter(Boolean))));
    });
}

async function main() {
    if (!logPath || !fromArg) { console.error('usage: node recover-failed-transcriptions.js <log> "YYYY-MM-DD HH:MM" [--dry]'); process.exit(2); }
    const cfg = serverAirtableConfig();
    const from = fromArg.replace('T', ' ');
    const all = parseLog(fs.readFileSync(logPath, 'utf8'))
        .filter(c => c.endCall >= from)
        .sort((a, b) => a.endCall.localeCompare(b.endCall));
    const logged = await loggedUuids();
    const limitArg = process.argv.find(a => a.startsWith('--limit='));
    const todo = all.filter(c => !logged.has(c.uuid)).slice(0, limitArg ? +limitArg.split('=')[1] : undefined);
    console.log(`calls in log since ${from}: ${all.length}; already in dial_log: ${all.length - todo.length}; to recover: ${todo.length}`);

    // Latest call per lead = its last computer call in the log (computer calls don't update the
    // Airtable UUID field), and only while the lead is still stuck on "בוצעה שיחה" — if anything set
    // a real status since (e.g. a phone-app dial), that newer call owns the lead's fields.
    const recs = await airtableRecords([...new Set(todo.map(c => c.recordId))], cfg);
    const lastByRecord = {};
    for (const c of all) if (!lastByRecord[c.recordId] || c.endCall > lastByRecord[c.recordId].endCall) lastByRecord[c.recordId] = c;
    for (const c of todo) {
        const f = recs[c.recordId] || {};
        c.latestForLead = lastByRecord[c.recordId] === c && String(f.call_status || '') === 'בוצעה שיחה';
    }
    const latest = todo.filter(c => c.latestForLead).length;
    console.log(`latest call of its lead (status will be fixed): ${latest}; older calls (history + count only): ${todo.length - latest}`);
    if (DRY) {
        const byDay = {};
        todo.forEach(c => { const k = `${c.endCall.slice(0, 10)} ${c.repEmail || c.repPhone}`; byDay[k] = (byDay[k] || 0) + 1; });
        console.log(JSON.stringify(byDay, null, 1));
        return;
    }

    const stats = { done: 0, failed: 0, noRecording: 0, statuses: {} };
    for (const [i, c] of todo.entries()) {
        const durationSec = c.duration || 0;
        const callInfo = {
            cdr_uniqueid: c.uuid, end_call: c.endCall, call_duration: durationSec,
            cdr_ani: c.repPhone, user_phone: c.donorPhone,
        };
        const dl = await downloadRecording(c.uuid);
        if (!dl.ok) {
            stats.noRecording++;
            console.log(`[${i + 1}/${todo.length}] ${c.uuid} ${c.recordId} no recording (${dl.error}) — status/count only`);
        } else {
            fs.writeFileSync(`${RECORDINGS_DIR}/${c.filename}`, dl.buf);
        }
        // Without audio the analyzer still runs the status + dial_log step (missing-audio path).
        const r = await runAnalyzer({
            uuid: c.uuid, callInfo, recordId: c.recordId, airtableConfig: cfg,
            recording: { filename: c.filename, filePath: `${RECORDINGS_DIR}/${c.filename}` },
            recovery: { latestForLead: c.latestForLead },
        });
        try { fs.unlinkSync(`${RECORDINGS_DIR}/${c.filename}`); } catch (_) {}
        const st = (r.out.match(/dial_log: (\S+( \S+)?)/) || [])[1] || 'none';
        stats.statuses[st] = (stats.statuses[st] || 0) + 1;
        if (r.code === 0) stats.done++; else stats.failed++;
        console.log(`[${i + 1}/${todo.length}] ${c.endCall} ${c.uuid} ${c.recordId} latest=${c.latestForLead} exit=${r.code} dial_log=${st}`);
        fs.writeFileSync(PROGRESS, JSON.stringify({ at: new Date().toISOString(), index: i + 1, total: todo.length, ...stats }));
        await sleep(1500);
    }
    console.log('SUMMARY', JSON.stringify(stats));
}

main().catch(e => { console.error('fatal', e); process.exit(1); });

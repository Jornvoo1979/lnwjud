import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const fail = message => { throw new Error(message); };
const here = name => fileURLToPath(new URL(name, import.meta.url));
const normalize = s => s.replace(/\r\n/g, '\n');
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true });
export function parsePatch(patch) {
  const sections = normalize(patch).split(/^diff --git /m);
  if (sections.shift() !== '' || !sections.length) fail('Invalid patch format');
  const seen = new Set();
  return sections.map(section => {
    const file = section.match(/^a\/([\w./-]+) b\/([\w./-]+)\n/);
    if (!file || file[1] !== file[2] || file[1].split('/').some(p => !p || p === '..' || p === '.') || seen.has(file[1])) fail('Unsupported patch path');
    seen.add(file[1]);
    const chunks = section.split(/^@@ /m);
    if (!chunks[0].includes('\n--- a/'+file[1]+'\n+++ b/'+file[1]+'\n') || chunks.length < 2) fail('Unsupported file diff: '+file[1]);
    const hunks = chunks.slice(1).map(chunk => {
      const [header,...body] = chunk.split('\n');
      const m = header.match(/^-(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!m) fail('Invalid hunk header');
      if (body.at(-1) === '') body.pop();
      if (body.some(line => !/^[ +\-]/.test(line))) fail('Unsupported hunk content');
      const old = body.filter(line => line[0] !== '+').map(line => line.slice(1));
      const next = body.filter(line => line[0] !== '-').map(line => line.slice(1));
      if (!old.length || old.length !== Number(m[2] ?? 1) || next.length !== Number(m[4] ?? 1)) fail('Invalid hunk count');
      return { start:Number(m[1]), old, next };
    });
    return { file:file[1], hunks };
  });
}
export function inspectContext(source, hunks) {
  const lines = normalize(source).split('\n');
  let cursor = 0;
  const conflicts = [];
  for (const h of hunks) {
    const matches = [];
    for (let i = cursor; i <= lines.length-h.old.length; i++) {
      if (h.old.every((line,j) => line === lines[i+j])) matches.push(i);
    }
    if (matches.length === 1) cursor = matches[0] + h.old.length;
    else conflicts.push({ oldStart:h.start, matches:matches.length });
  }
  return conflicts;
}
export function check(cwd, ref, patch, files) {
  if (!ref || ref.startsWith('-')) fail('Provide an explicit upstream commit or ref');
  const commit = git(cwd,['rev-parse','--verify','--end-of-options',ref+'^{commit}']).trim();
  if (!/^[a-f0-9]{40,64}$/.test(commit)) fail('Invalid commit');
  const parsed = parsePatch(patch);
  if (parsed.length !== files.length || parsed.some(f=>!files.includes(f.file))) fail('Patch differs from manifest file allowlist');
  const results = parsed.map(({file,hunks}) => {
    const conflicts = inspectContext(git(cwd,['show',commit+':'+file]),hunks);
    return {file,hunks:hunks.length,status:conflicts.length?'review_required':'context_matches',conflicts};
  });
  return {commit,results,pass:results.every(r=>r.status==='context_matches'),scope:'read-only exact-context preflight; not an apply, test, or deployment approval'};
}
if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) {
  try {
    const [cwd,ref,...rest] = process.argv.slice(2);
    if (!cwd || !ref || rest.length) fail('Usage: node check-upstream.mjs <checkout-path> <upstream-ref>');
    const manifest = JSON.parse(readFileSync(here('manifest.json'),'utf8'));
    const result = check(cwd,ref,readFileSync(here('runtime-fixes.patch'),'utf8'),manifest.files);
    console.log(JSON.stringify(result,null,2));
    if (!result.pass) process.exitCode=2;
  } catch (error) { console.error(error.message); process.exitCode=1; }
}

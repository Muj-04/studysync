// The nightly backup runs from a public repository. These checks pin the rules
// that keep a dump private and restorable; the script itself is exercised
// against a real Postgres (see the header of scripts/db/restore-rehearsal.sh).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const workflow = fs.readFileSync('.github/workflows/db-backup.yml', 'utf8').replace(/\r\n/g, '\n');
const script = fs.readFileSync('scripts/db/restore-rehearsal.sh', 'utf8');
const stepNames = [...workflow.matchAll(/^      - (?:name: (.+)|uses: (actions\/checkout.+))$/gm)].map(match => match[1] ?? match[2]);
const step = (name) => {
  const start = workflow.indexOf(`      - name: ${name}\n`);
  assert.ok(start >= 0, `step "${name}" exists`);
  const next = workflow.indexOf('\n      - ', start + 1);
  return workflow.slice(start, next < 0 ? undefined : next);
};

test('the dump is encrypted to a public key; the passphrase is only the fallback', () => {
  const encrypt = step('Encrypt');
  assert.match(encrypt, /--recipient "\$FINGERPRINT"[\s\S]*--encrypt/);
  assert.match(encrypt, /list-secret-keys[\s\S]*exit 1/, 'a private key pasted into the variable stops the run');
  assert.match(step('Check configuration'), /BACKUP_PUBLIC_KEY[\s\S]*encryption=public-key[\s\S]*elif[\s\S]*encryption=passphrase[\s\S]*::warning::/);
  assert.doesNotMatch(workflow, /secrets\.BACKUP_(PRIVATE|SECRET)_KEY/, 'the private key never reaches CI');
});

test('only the encrypted file is stored, and the private repository is checked before the upload', () => {
  const store = step('Store in the private backup repository');
  assert.ok(store.indexOf("--jq '.private'") < store.indexOf('gh release create'), 'privacy check comes first');
  assert.match(store, /"\$BACKUP_REPO" = "\$GITHUB_REPOSITORY"[\s\S]*exit 1/);
  for (const upload of workflow.match(/(gh release create.*|path: .*)/g)) assert.match(upload, /\.dump\.gpg/, upload);
  assert.match(step('Store as a workflow artifact'), /steps\.encrypt\.outcome == 'success' && steps\.private\.outcome != 'success'/, 'fallback when the private repository is not set up or failed');
});

test('the rehearsal runs after the backup is stored, and the plain dump is always removed', () => {
  const order = name => stepNames.indexOf(name);
  assert.ok(order('Store in the private backup repository') < order('Restore rehearsal'));
  assert.ok(order('Store as a workflow artifact') < order('Restore rehearsal'));
  assert.equal(order('Remove the unencrypted dump'), stepNames.length - 1);
  assert.match(step('Remove the unencrypted dump'), /if: always\(\)[\s\S]*shred -u/);
  assert.match(step('Restore rehearsal'), /REHEARSAL_PUBLIC_LOG: '1'[\s\S]*@localhost:5432/);
});

test('pruning never deletes the newest backups', () => {
  assert.match(workflow, /KEEP_AT_LEAST: [1-9]/);
  assert.match(step('Store in the private backup repository'), /sort -r \| tail -n "\+\$\(\(KEEP_AT_LEAST \+ 1\)\)"[\s\S]*-lt "\$cutoff"[\s\S]*gh release delete/);
});

test('a backup\'s age comes from its publish date, not from the commit its tag points to', () => {
  // Every backup release is tagged on the same commit of the backup repository,
  // so created_at is identical for all of them and would age them all at once.
  const store = step('Store in the private backup repository');
  assert.match(store, /\[\.published_at, \.tag_name\]/);
  assert.doesNotMatch(store, /\.created_at/);
});

test('the rehearsal script refuses anything but an empty local database and keeps rows out of a public log', () => {
  assert.doesNotMatch(script, /\r/, 'LF line endings (see .gitattributes)');
  assert.match(script, /^set -euo pipefail$/m);
  assert.match(script, /\*\) echo "Refusing: the rehearsal target must be a throwaway database on localhost\." >&2; exit 2 ;;/);
  assert.match(script, /already has \$existing table\(s\)[\s\S]*exit 2/);
  assert.match(script, /REHEARSAL_PUBLIC_LOG[\s\S]*else\n\s+cat "\$WORK\/restore\.err" >&2/);
  assert.match(script, /--data-only --no-owner --exit-on-error/);
  assert.match(fs.readFileSync('.gitattributes', 'utf8'), /^\*\.sh text eol=lf$/m);
});

test('the README explains setup, restore and what is not covered', () => {
  const readme = fs.readFileSync('README.md', 'utf8');
  for (const name of ['BACKUP_PUBLIC_KEY', 'BACKUP_REPO', 'BACKUP_REPO_TOKEN', 'SUPABASE_DB_URL']) assert.ok(readme.includes(`\`${name}\``), name);
  assert.match(readme, /not backed up by this workflow/);
  assert.match(readme, /TRUNCATE public\.plan_limits/);
});

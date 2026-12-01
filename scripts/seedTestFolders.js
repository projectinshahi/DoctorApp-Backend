// PRODUCTION-SAFE, IDEMPOTENT. Creates the Tests folder tree that mirrors the
// client's reference folders ("Dr.SKM App"), so mock tests can be filed as
// License type -> [Specialty] -> Exam, plus a top-level "General Mock Tests".
//
//   node scripts/seedTestFolders.js --confirm-host <db host>
//   node scripts/seedTestFolders.js --dry-run          (prints the tree, no database)
//
// Upserts by (parent, name), ignoring case: a folder that already exists is
// kept (its id, its tests, its exact spelling) and only its sortOrder is set
// back to the reference order. Nothing is ever deleted or renamed, and folders
// an admin added are left alone. Running it twice changes nothing the second
// time.
//
// Display names are cleaned from the reference: the "1-", "2-", "z--" sort
// prefixes are dropped (sortOrder keeps the order instead), double spaces are
// collapsed, SHOUTED words are title-cased where they are not acronyms
// ("DHA EXAM" -> "DHA Exam") and "Opthalmology" is spelled "Ophthalmology".
// Subject/topic folders under each GP exam (INTERNAL MED/1.CARDIOLOGY …) hold
// no tests in the reference, so they are not created.
//
// Confirmation: --confirm-host must equal the host in DATABASE_URL, exactly as
// in createFirstAdmin.js (same helpers), so a pasted command cannot hit the
// wrong database. Run `npx prisma migrate deploy` with the same DATABASE_URL
// first (the test_folders table comes from migration 20261201090000_test_folders).
//
// Exit codes: 0 done, 1 bad arguments or a database error, 2 refused.

const DATABASE_URL_FROM_SHELL = Object.prototype.hasOwnProperty.call(process.env, 'DATABASE_URL');
require('dotenv').config({ quiet: true, override: false });

const { parseDbTarget, checkConfirmHost, isNotMigratedError, redact } = require('./createFirstAdmin');

const LOCK_KEY = 'seedTestFolders';
const MIGRATE_HINT = 'The test_folders table does not exist. Run `npx prisma migrate deploy` first (with the same DATABASE_URL), then run this script again.';

const GP_EXAMS = [
  'DHA-GP', 'HAAD-DoH-GP', 'KWT Prometric', 'MOHAP-GP', 'NHRA-GP', 'OMSB-GP', 'QCHP-GP', 'SHA-GP', 'SMLE-GP',
];
const SPECIALIST_EXAMS = [
  'DHA Exam', 'DoH (HAAD) Exam', 'Kuwait Prometric Exam', 'MOHAP-UAE Exam', 'NHRA Exam (Bahrain)',
  'OMSB Exam', 'QCHP Exam', 'SHA Exam', 'SMLE',
];
const SPECIALTIES = [
  'Dermatology', 'ENT', 'Internal Medicine', 'Obstetrics and Gynaecology', 'Ophthalmology', 'Pediatrics',
];

/** The reference tree: [{ name, children }], in display order. */
const TREE = [
  { name: 'GP License Exam', children: GP_EXAMS.map((name) => ({ name, children: [] })) },
  {
    name: 'Specialist License Exam',
    children: SPECIALTIES.map((name) => ({
      name, children: SPECIALIST_EXAMS.map((exam) => ({ name: exam, children: [] })),
    })),
  },
  { name: 'General Mock Tests', children: [] },
];

const USAGE = [
  'Usage: node scripts/seedTestFolders.js --confirm-host <db host>',
  '       node scripts/seedTestFolders.js --dry-run',
  '',
  'Creates (or re-orders) the Tests folder tree. Idempotent; never deletes or renames.',
  '',
  '  --confirm-host <host>   required to write; must equal the host in DATABASE_URL',
  '  --dry-run               print the tree and exit without touching any database',
  '  -h, --help              show this help',
  '',
  'DATABASE_URL is read from the shell, or from .env if the shell does not set it.',
  'Exit codes: 0 done, 1 bad arguments or database error, 2 refused.',
].join('\n');

// ── pure helpers (unit-tested in seedTestFolders.test.js) ──

function parseArgs(argv) {
  let confirmHost;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (arg === '--confirm-host') {
      if (i + 1 >= argv.length) return { error: `--confirm-host needs a value.\n\n${USAGE}` };
      confirmHost = String(argv[++i]);
      continue;
    }
    if (arg.startsWith('--confirm-host=')) { confirmHost = arg.slice('--confirm-host='.length); continue; }
    return { error: `Unknown argument "${arg}".\n\n${USAGE}` };
  }
  if (dryRun) return { dryRun: true };
  if (confirmHost === undefined || confirmHost.trim() === '') {
    return { error: `--confirm-host <db host> is required: the host part of DATABASE_URL, to confirm the target.\n\n${USAGE}` };
  }
  return { dryRun: false, confirmHost: confirmHost.trim() };
}

/** Depth-first list of { path: [names…], name, sortOrder } for the tree. */
function flatten(tree, parents = []) {
  const out = [];
  tree.forEach((node, index) => {
    const path = [...parents, node.name];
    out.push({ path, name: node.name, sortOrder: index });
    out.push(...flatten(node.children, path));
  });
  return out;
}

function describe(tree) {
  return flatten(tree).map((n) => `${'  '.repeat(n.path.length - 1)}${n.name}`).join('\n');
}

/**
 * Writes the tree through `db` (a Prisma client or transaction). Folders are
 * matched by parent + case-insensitive name. Returns { created, reordered, kept }.
 */
async function upsertTree(db, tree, parentId = null, stats = { created: 0, reordered: 0, kept: 0 }) {
  for (let index = 0; index < tree.length; index++) {
    const node = tree[index];
    let folder = await db.testFolder.findFirst({
      where: { parentId, name: { equals: node.name, mode: 'insensitive' } },
      select: { id: true, sortOrder: true },
    });
    if (!folder) {
      folder = await db.testFolder.create({
        data: { name: node.name, parentId, sortOrder: index },
        select: { id: true, sortOrder: true },
      });
      stats.created += 1;
    } else if (folder.sortOrder !== index) {
      await db.testFolder.update({ where: { id: folder.id }, data: { sortOrder: index }, select: { id: true } });
      stats.reordered += 1;
    } else {
      stats.kept += 1;
    }
    await upsertTree(db, node.children, folder.id, stats);
  }
  return stats;
}

// ── DB work ──

async function main({ argv = process.argv.slice(2), env = process.env, log = console.log, logError = console.error } = {}) {
  const args = parseArgs(argv);
  if (args.help) { log(USAGE); return 0; }
  if (args.error) { logError(args.error); return 1; }

  if (args.dryRun) {
    log(describe(TREE));
    log(`\n${flatten(TREE).length} folders. Dry run: no database was opened.`);
    return 0;
  }

  const databaseUrl = env.DATABASE_URL;
  const secrets = { databaseUrl };
  if (!databaseUrl) { logError('DATABASE_URL is not set (neither in the shell nor in .env).'); return 1; }
  const target = parseDbTarget(databaseUrl);
  if (!target) { logError('Could not read a host from DATABASE_URL.'); return 1; }
  secrets.host = target.host;

  log(`Database host: ${target.host}`);
  log(`Database name: ${target.database}`);
  log(DATABASE_URL_FROM_SHELL
    ? 'DATABASE_URL:  from the shell environment (value not shown)'
    : 'DATABASE_URL:  from .env (value not shown)');

  const confirm = checkConfirmHost(args.confirmHost, target.host);
  if (!confirm.ok) { logError(`REFUSED: ${confirm.reason}`); return 2; }

  const { PrismaClient } = require('../src/generated/prisma');
  const { PrismaPg } = require('@prisma/adapter-pg');
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  try {
    const stats = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK_KEY}::text))::text AS locked`;
      return upsertTree(tx, TREE);
    }, { timeout: 60000, maxWait: 10000 });
    log(`Folders: ${stats.created} created, ${stats.reordered} re-ordered, ${stats.kept} already in place.`);
    return 0;
  } catch (error) {
    if (isNotMigratedError(error)) { logError(MIGRATE_HINT); return 1; }
    const code = error && error.code ? ` [${error.code}]` : '';
    logError(`Database error${code}: ${redact(error && error.message ? error.message : error, secrets)}`);
    return 1;
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = { TREE, parseArgs, flatten, describe, upsertTree, main, USAGE };

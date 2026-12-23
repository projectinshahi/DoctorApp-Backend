// PRODUCTION-SAFE. Creates a student account for App Store / Google Play
// review: verified, with a password, so it can sign in with email + password.
// Reviewers cannot receive the emailed login code, so the email must also be
// in OTP_BYPASS_EMAILS on the server (password login then skips the code),
// and in REVIEW_ACCOUNT_EMAILS (no one-device limit). Paid content is opened
// afterwards with scripts/grantFullAccess.js <email> true.
//
//   node scripts/createReviewAccount.js <email> <password> --confirm-host <db host> [--reset] [--name <name>]
//   node scripts/createReviewAccount.js <email> - --confirm-host <db host>   (password from $REVIEW_ACCOUNT_PASSWORD)
//
// - No account with that email      -> CREATE (role student, status verified).
// - Account exists, --reset         -> UPDATE: new password, status verified,
//                                      any login code cleared, every session
//                                      signed out. Refused if it is blocked.
// - Account exists, no --reset      -> refuse (never overwrites by accident).
//
// Password: at least 8 characters (the signup rule), hashed exactly like
// signup (auth.service hashPassword). Never printed, nor is the hash or the
// database URL. --confirm-host must equal the DATABASE_URL host (same check
// as createFirstAdmin.js). A DATABASE_URL set in the shell wins over .env.
//
// Exit codes: 0 done, 1 bad arguments or a database error, 2 refused.

const DATABASE_URL_FROM_SHELL = Object.prototype.hasOwnProperty.call(process.env, 'DATABASE_URL');
require('dotenv').config({ quiet: true, override: false });
const { parseDbTarget, checkConfirmHost, isNotMigratedError, redact } = require('./createFirstAdmin');

const MIN_PASSWORD_LENGTH = 8; // auth.controller MIN_PASSWORD
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/; // auth.controller EMAIL_RE
const PASSWORD_ENV = 'REVIEW_ACCOUNT_PASSWORD';

const USAGE = [
  'Usage: node scripts/createReviewAccount.js <email> <password> --confirm-host <db host> [--reset] [--name <name>]',
  '',
  'Creates a verified student account with a password, for App Store / Play review.',
  '',
  '  <email>                 trimmed and lower-cased',
  `  <password>              at least ${MIN_PASSWORD_LENGTH} characters, or - to read it from ${PASSWORD_ENV}`,
  '  --confirm-host <host>   required; must equal the host in DATABASE_URL',
  '  --reset                 the account exists: replace its password, mark it verified,',
  '                          sign out every session',
  '  --name <name>           display name (default "App Review")',
  '',
  'Then: node scripts/grantFullAccess.js <email> true',
  'Exit codes: 0 done, 1 bad arguments or database error, 2 refused.',
].join('\n');

// Never echoes argument values: a mistyped line could put the password anywhere.
function parseArgs(argv, env = {}) {
  const positional = [];
  let reset = false;
  let confirmHost;
  let name = 'App Review';
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--reset') { reset = true; continue; }
    if (arg === '--confirm-host' || arg === '--name') {
      if (i + 1 >= argv.length) return { error: `${arg} needs a value.\n\n${USAGE}` };
      const value = String(argv[++i]);
      if (arg === '--name') name = value.trim(); else confirmHost = value;
      continue;
    }
    if (arg.startsWith('--confirm-host=')) { confirmHost = arg.slice('--confirm-host='.length); continue; }
    if (arg.startsWith('--')) return { error: `Unknown option (not shown, in case it was the password).\n\n${USAGE}` };
    positional.push(arg);
  }

  if (positional.length !== 2) {
    return { error: `Expected exactly 2 arguments, <email> and <password>; got ${positional.length}.\n\n${USAGE}` };
  }
  const email = positional[0].trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return { error: `The first argument is not a valid email address.\n\n${USAGE}` };

  let password = positional[1];
  let passwordSource = 'argument';
  if (password === '-') {
    password = env[PASSWORD_ENV];
    passwordSource = `${PASSWORD_ENV} environment variable`;
    if (typeof password !== 'string' || password === '') {
      return { error: `Password argument is "-" but ${PASSWORD_ENV} is not set or is empty.` };
    }
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters (same rule as signup).` };
  }
  if (confirmHost === undefined || confirmHost.trim() === '') {
    return { error: `--confirm-host <db host> is required: the host part of DATABASE_URL.\n\n${USAGE}` };
  }
  return { email, password, passwordSource, reset, name: name || 'App Review', confirmHost: confirmHost.trim() };
}

// existing: null or { id, status }. Returns { action: 'create' | 'update' | 'refuse', reason? }.
function decideAction(existing, reset) {
  if (!existing) return { action: 'create' };
  if (!reset) {
    return { action: 'refuse', reason: `A student with this email already exists (id ${existing.id}). Pass --reset to replace its password. Nothing was written.` };
  }
  if (existing.status === 'blocked') {
    return { action: 'refuse', reason: `Student id ${existing.id} is blocked. Unblock it in the admin app first. Nothing was written.` };
  }
  return { action: 'update' };
}

async function main({ argv = process.argv.slice(2), env = process.env, log = console.log, logError = console.error } = {}) {
  const args = parseArgs(argv, env);
  if (args.help) { log(USAGE); return 0; }
  if (args.error) { logError(args.error); return 1; }

  const databaseUrl = env.DATABASE_URL;
  const secrets = { databaseUrl, password: args.password };
  if (!databaseUrl) { logError('DATABASE_URL is not set (neither in the shell nor in .env).'); return 1; }
  const target = parseDbTarget(databaseUrl);
  if (!target) { logError('Could not read a host from DATABASE_URL.'); return 1; }
  secrets.host = target.host;

  log(`Database host: ${target.host}`);
  log(`DATABASE_URL:  from ${DATABASE_URL_FROM_SHELL ? 'the shell environment' : '.env'} (value not shown)`);
  const confirm = checkConfirmHost(args.confirmHost, target.host);
  if (!confirm.ok) { logError(`REFUSED: ${confirm.reason}`); return 2; }

  const { PrismaClient } = require('../src/generated/prisma');
  const { PrismaPg } = require('@prisma/adapter-pg');
  const { hashPassword } = require('../src/services/auth.service');
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  try {
    const passwordHash = await hashPassword(args.password);
    secrets.passwordHash = passwordHash;

    const existing = await prisma.user.findUnique({ where: { email: args.email }, select: { id: true, status: true } });
    const decision = decideAction(existing, args.reset);
    if (decision.action === 'refuse') { logError(`REFUSED: ${decision.reason}`); return 2; }

    const select = { id: true, email: true, role: true, status: true, fullAccess: true };
    let user;
    let revoked = 0;
    if (decision.action === 'create') {
      user = await prisma.user.create({
        data: { email: args.email, name: args.name, password: passwordHash, role: 'student', status: 'verified' },
        select,
      });
    } else {
      user = await prisma.user.update({
        where: { id: existing.id },
        data: {
          password: passwordHash, status: 'verified',
          emailOtpHash: null, emailOtpExpiresAt: null, emailOtpAttempts: 0, emailOtpSentAt: null,
        },
        select,
      });
      ({ count: revoked } = await prisma.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      }));
    }

    log(`${decision.action === 'create' ? 'CREATED' : 'UPDATED'}: student id ${user.id} (${user.email}), role ${user.role}, status ${user.status}, fullAccess ${user.fullAccess}.`);
    log(`Password: from the ${args.passwordSource} (not shown).`);
    if (decision.action === 'update') log(`Sessions signed out: ${revoked}.`);
    if (!user.fullAccess) log(`Next: node scripts/grantFullAccess.js ${user.email} true`);
    return 0;
  } catch (error) {
    if (isNotMigratedError(error)) { logError('The database is not migrated. Run `npx prisma migrate deploy` first.'); return 1; }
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

module.exports = { parseArgs, decideAction, main, PASSWORD_ENV, MIN_PASSWORD_LENGTH };

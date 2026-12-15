import { stdin, stdout, stderr } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { uuid } from '../packages/domain/src/index.js';
import { ContextService } from '../packages/application/src/index.js';
import { connectDatabase } from '../packages/storage/src/index.js';

async function main() {
  if (!stdin.isTTY || !stdout.isTTY) throw Error('Interactive confirmation required');
  const id = uuid.parse(process.argv[2]);
  const url = process.env.RELORY_APPROVAL_DATABASE_URL;
  if (!url) throw Error('Approval login required');
  const tls = !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname);
  const db = await connectDatabase(url, tls, process.env.RELORY_APPROVAL_DATABASE_CA, 1);
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const service = new ContextService(db);
    const preview = await service.reviewHandoffAction({ id });
    // Only the authenticated reviewer sees this exact preview on their terminal.
    stdout.write(JSON.stringify(preview, null, 2) + '\n');
    const expected = 'approve ' + preview.digest;
    const input = await terminal.question(
      'To apply exactly this change, type approve followed by its full digest. ',
    );
    if (input !== expected) {
      stdout.write('Action left pending.\n');
      return;
    }
    const result = await service.reviewHandoffAction({ id, digest: preview.digest });
    stdout.write(JSON.stringify(result) + '\n');
  } finally {
    terminal.close();
    await db.close();
  }
}

void main().catch(() => {
  stderr.write(
    'Action unavailable, expired, changed, or not authorized for this approval login.\n',
  );
  process.exitCode = 1;
});

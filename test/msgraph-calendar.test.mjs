import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { projectCalendarBrief } from '../src/collectors/msgraph-calendar.mjs';
import { createStore } from '../src/db/store.mjs';
import { buildApp } from '../src/server/app.mjs';

test('M365 default calendar is read-only, paginates, links exact mail clues and hides revoked evidence', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-calendar-'));
  const store = createStore({ dbPath: join(dir, 'calendar.sqlite'), vaultDir: join(dir, 'vault') });
  const nowMs = Date.parse('2026-03-08T16:00:00Z'); // Spring DST transition in New York
  const address = 'customer@example.com';
  const subject = 'Project Amber contract review';
  const date = (hour) => ({ dateTime: '2026-03-08T' + hour + ':00:00.0000000', timeZone: 'UTC' });
  const fixture = {
    id: 'outlook-event', subject, sensitivity: 'normal', start: date('17'), end: date('18'),
    organizer: { emailAddress: { address: 'owner@example.com' } },
    attendees: [{ emailAddress: { address } }],
    webLink: 'https://outlook.office.com/calendar/item/outlook-event',
  };
  let calendarMode = 'normal';
  let calendarRequests = 0;
  let firstPage;
  const app = buildApp({
    store, requireAuth: true, adminKey: 'test-calendar-admin',
    collectorRunnerOptions: {
      now: () => nowMs,
      async fetchRequest(url, init) {
        assert.equal(init.method, 'GET');
        assert.equal(url.origin, 'https://graph.microsoft.com');
        if (url.pathname.endsWith('/messages/delta')) {
          return Response.json({ value: [], '@odata.deltaLink': url.href });
        }
        assert.equal(url.pathname, '/v1.0/me/calendarView');
        assert.equal(init.headers.Prefer, 'outlook.timezone="UTC"');
        assert.equal(init.redirect, 'error');
        calendarRequests += 1;
        if (calendarMode === 'denied') return Response.json({ error: { code: 'ErrorAccessDenied' } }, { status: 403 });
        if (url.searchParams.has('$skiptoken')) return Response.json({ value: [fixture, {
          ...fixture, id: 'another-project', subject: 'Other priority meeting', webLink: 'https://example.com/elsewhere',
        }] });
        firstPage = new URL(url);
        const next = new URL(url);
        next.searchParams.set('$skiptoken', 'page-2');
        if (calendarMode === 'broken-page') next.hostname = 'graph.microsoft.us';
        return Response.json({ value: [
          fixture, { ...fixture, id: 'private', sensitivity: 'private' },
          { ...fixture, id: 'cancelled', isCancelled: true },
          { ...fixture, id: 'declined', responseStatus: { response: 'declined' } },
        ], '@odata.nextLink': next.href });
      },
    },
  });
  t.after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const headers = { 'x-briefdesk-admin-key': 'test-calendar-admin' };
  const putConnection = (payload) => app.inject({ method: 'POST', url: '/api/v1/connections', headers, payload });
  const sync = () => app.inject({ method: 'POST', url: '/api/v1/connections/outlook/sync', headers });
  assert.equal((await putConnection({
    id: 'outlook', channel: 'msgraph', scope: { folders: ['Inbox'], calendar: { enabled: true, timezone: 'America/New_York' } },
    credential: { kind: 'msgraph_oauth', accessToken: 'sample-token' },
  })).statusCode, 200);
  assert.equal((await putConnection({ channel: 'gmail', calendar: { enabled: true } })).json().error, 'calendar_requires_msgraph');
  assert.equal((await app.inject({ url: '/api/v1/brief' })).statusCode, 401);

  for (const [id, sender, title] of [
    ['match', address, 'Re: ' + subject],
    ['same-subject', 'somebody@example.com', subject],
    ['same-sender', address, 'Different subject'],
  ]) {
    const result = await store.ingestSources({
      connection: { id: 'mail-source', channel: 'email' }, nowMs,
      sources: [{
        nativeId: id, channel: 'email', occurredAt: new Date(nowMs).toISOString(),
        sender: { channel: 'email', nativeId: sender, displayName: 'Test' },
        metadata: { subject: title }, text: 'Send the updated contract.',
      }],
    });
    store.upsertWorkItem({
      publishKey: id, status: 'published', title: id, summary: '', candidate: {},
      citations: [{ sourceVersionId: result.sources[0].id, quote: 'Send the updated contract.' }],
      nowMs,
    });
  }
  const items = store.queryBrief({ status: 'pending' }).items;
  const projection = () => projectCalendarBrief(store, items, { nowMs });
  assert.equal((await projection()).sources[0].status, 'pending');
  const response = await sync();
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().ok, true);
  assert.equal(calendarRequests, 2);
  assert.equal(firstPage.searchParams.get('startDateTime'), '2026-03-08T05:00:00.000Z');
  assert.equal(firstPage.searchParams.get('endDateTime'), '2026-03-09T04:00:00.000Z');
  assert.doesNotMatch(firstPage.searchParams.get('$select'), /body|attachments|onlineMeetingUrl/i);
  const view = await projection();
  assert.equal(view.sources[0].status, 'complete');
  assert.equal(view.meetings.length, 2);
  assert.deepEqual(view.meetings[0].followUps.map(({ title }) => title), ['match']);
  assert.equal(view.meetings[1].followUps.length, 0);
  assert.equal(view.meetings[1].webUrl, null);
  assert.doesNotMatch(JSON.stringify(view), /customer@example\.com|sample-token/);

  store.updateConnectionStatus({ connectionId: 'mail-source', status: 'revoked' });
  assert.equal((await projection()).meetings[0].followUps.length, 0);

  calendarMode = 'broken-page';
  await sync();
  assert.equal(calendarRequests, 3);
  assert.equal((await projection()).sources[0].status, 'gap');
  assert.deepEqual((await projection()).meetings, []);
  assert.equal(store.listConnections().find(({ id }) => id === 'outlook').status, 'active');

  calendarMode = 'denied';
  await sync();
  assert.equal((await projection()).sources[0].reason, 'calendar_permission_required');
  assert.equal(store.getCredentialMetadata({ connectionId: 'outlook' }).status, 'active');

  calendarMode = 'normal';
  await sync();
  assert.equal((await projection()).meetings.length, 2);
  store.markCredentialStatus({ connectionId: 'outlook', kind: 'msgraph_oauth', status: 'revoked' });
  const revoked = await projection();
  assert.ok(!revoked || revoked.meetings.length === 0);
});

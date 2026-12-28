import { z } from 'zod';
import { Conflict, UserError } from './errors.js';
import { occurrenceStart, seriesKey, type CalEvent, type DeviceEdit } from '../shared/types.js';
import { NotFound, type Planner } from './planner.js';
import { iso } from './store.js';

const when = z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'Not a valid date');

/**
 * One sync from the iOS or macOS app.
 *
 * events: everything on the device's calendars inside [from, to), except the
 *   "Planner" calendar the app writes task blocks into. Replaces the previous
 *   mirror for that window, so the scheduler sees real busy time.
 * blockChanges: Planner events (task blocks and events created in Planner) the
 *   user moved or deleted in Apple Calendar since the last sync. The app knows
 *   because it remembers which ones it wrote.
 *
 * appliedEdits / failedEdits: the bridge's report on `deviceEdits` it was handed
 *   by an earlier sync.
 *
 * The response lists the Planner events in the window as the server now has
 * them (`blocks`, named for task blocks, which came first); the app makes the
 * Planner calendar match it. `deviceEdits` are changes made in Planner to the
 * device's own events, for the app to make in Apple Calendar and report back.
 */
export const DeviceSync = z.object({
  /** Which device is sending. Older apps leave it out and are not checked. */
  device: z.object({ id: z.string().min(1).max(100), name: z.string().max(100) }).optional(),
  /** Make this device the calendar bridge, replacing whichever one was. */
  takeOver: z.boolean().optional(),
  from: when,
  to: when,
  events: z
    .array(
      z.object({
        // For recurring events, the app sends an id per occurrence (identifier + start).
        externalId: z.string().min(1).max(500),
        title: z.string().max(500),
        notes: z.string().max(5000).optional(),
        startAt: when,
        endAt: when,
        allDay: z.boolean().optional(),
        /** The calendar shows it as Free (EKEventAvailability.free). */
        free: z.boolean().optional(),
      }),
    )
    .max(5000),
  blockChanges: z
    .array(
      z.union([
        z.object({ id: z.string(), deleted: z.literal(true) }),
        z.object({ id: z.string(), startAt: when, endAt: when }),
      ]),
    )
    .max(1000)
    .optional(),
  appliedEdits: z.array(z.string().max(100)).max(1000).optional(),
  failedEdits: z.array(z.object({ id: z.string().max(100), reason: z.string().max(500) })).max(1000).optional(),
});

export type DeviceSyncInput = z.infer<typeof DeviceSync>;

export interface DeviceSyncResult {
  upserted: number;
  removed: number;
  /** Events created in Planner, task blocks and plain events alike. */
  blocks: CalEvent[];
  /** Block changes that could not be applied, and device edits the app couldn't make, with the reason. */
  rejected: { id: string; reason: string }[];
  /** Changes made in Planner to device events, for the app to make in Apple Calendar. */
  deviceEdits: DeviceEdit[];
}

/**
 * What a pending edit means for an event the device still sends: leave it out (deleted in
 * Planner, not yet in the calendar), use the edit's times (moved), or take it as it is.
 */
function pendingView(edits: DeviceEdit[], externalId: string, startAt: string): 'skip' | { startAt: string; endAt: string } | null {
  for (const edit of edits) {
    if (edit.kind === 'delete') {
      if (edit.externalId === externalId) return 'skip';
      const sameSeries = seriesKey({ id: '', source: 'device', externalId }) === seriesKey({ id: '', source: 'device', externalId: edit.externalId });
      const at = occurrenceStart(externalId) ?? startAt;
      if (edit.span === 'future' && sameSeries && Date.parse(at) >= Date.parse(edit.occurrenceStartAt)) return 'skip';
    } else if (edit.externalId === externalId && edit.startAt && edit.endAt) {
      return { startAt: edit.startAt, endAt: edit.endAt };
    }
  }
  return null;
}

/** A bridge that hasn't synced for this long is presumed gone, and another device may take over. */
export const BRIDGE_STALE_MS = 2 * 86400_000;

export interface Bridge {
  id: string;
  name: string;
  at: string;
}

/**
 * Only one calendar source at a time. With Google Calendar connected, the server reads
 * your calendar from Google, so a device mirroring the same calendars would double
 * every event. And only one device may be the bridge, or the mirror flips between
 * devices and a shared Planner calendar gets duplicates.
 */
export function checkBridge(planner: Planner, input: Pick<DeviceSyncInput, 'device' | 'takeOver'>): void {
  if (planner.google.status().connected) {
    throw new Conflict(
      'Google Calendar is connected on the server, so Planner reads your calendar from Google. Turn off "Sync this device\'s calendars" here, or disconnect Google in Settings.',
      { code: 'google_connected' },
    );
  }
  if (!input.device) return;
  const bridge = planner.store.getValue<Bridge>('device_bridge');
  const fresh = bridge && Date.now() - Date.parse(bridge.at) < BRIDGE_STALE_MS;
  if (bridge && fresh && bridge.id !== input.device.id && !input.takeOver) {
    throw new Conflict(`${bridge.name || 'Another device'} is already syncing your calendars with Planner. Use this device instead?`, {
      code: 'other_bridge',
      details: { bridge: { name: bridge.name, lastSyncAt: bridge.at } },
    });
  }
}

export async function syncDevice(planner: Planner, input: DeviceSyncInput): Promise<DeviceSyncResult> {
  const { store } = planner;
  checkBridge(planner, input);
  const from = iso(input.from);
  const to = iso(input.to);
  if (to <= from) throw new UserError('The sync window must end after it starts.');

  // What the bridge made of the edits it was handed last time.
  const rejected: DeviceSyncResult['rejected'] = planner.settleDeviceEdits(input.appliedEdits ?? [], input.failedEdits ?? []);
  const edits = planner.pendingDeviceEdits();

  // Mirror device events. Done in one transaction so a half-applied sync never shows.
  const seen = new Set<string>();
  let upserted = 0;
  let removed = 0;
  store.transaction(() => {
    for (const e of input.events) {
      const startAt = iso(e.startAt);
      const endAt = iso(e.endAt);
      if (endAt <= startAt || seen.has(e.externalId)) continue;
      const pending = pendingView(edits, e.externalId, startAt);
      if (pending === 'skip') continue;
      seen.add(e.externalId);
      const fields = {
        title: e.title || '(no title)', notes: e.notes ?? '', allDay: !!e.allDay, calendarFree: !!e.free,
        ...(pending ?? { startAt, endAt }),
      };
      const existing = store.getEventByExternalId('device', e.externalId);
      if (existing) store.updateEvent(existing.id, fields);
      else store.createEvent({ ...fields, externalId: e.externalId, source: 'device' });
      upserted++;
    }
    for (const e of store.listEvents({ from, to })) {
      if (e.source === 'device' && !seen.has(e.externalId!)) {
        store.deleteEvent(e.id);
        removed++;
      }
    }
  });

  // Apply what the user did in Apple Calendar to events Planner wrote there.
  for (const c of input.blockChanges ?? []) {
    const block = store.getEvent(c.id);
    if (!block) continue; // already gone: nothing to do
    if (block.source !== 'local') {
      rejected.push({ id: c.id, reason: 'Not an event created in Planner.' });
      continue;
    }
    try {
      if ('deleted' in c) await planner.deleteEvent(c.id);
      else await planner.updateEvent(c.id, { startAt: c.startAt, endAt: c.endAt });
    } catch (err) {
      if (err instanceof NotFound) continue;
      rejected.push({ id: c.id, reason: (err as Error).message });
    }
  }

  // Only Planner's own events: device events came from the device, and Google
  // events reach the device through the Google account itself.
  const blocks = store.listEvents({ from, to }).filter((e) => e.source === 'local');
  const at = new Date().toISOString();
  store.setValue('device_last_sync', { at, from, to, events: upserted });
  if (input.device) store.setValue('device_bridge', { id: input.device.id, name: input.device.name, at } satisfies Bridge);
  return { upserted, removed, blocks, rejected, deviceEdits: planner.pendingDeviceEdits() };
}

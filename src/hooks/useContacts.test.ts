import { describe, it, expect, beforeEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { Contact } from '@/types/contact';

// Mock in-memory Supabase table for contacts
let mockDbRows: Contact[] = [];
let mockFailInsert = false;

vi.mock('@/lib/supabase', () => {
  const createQueryBuilder = () => {
    const state: {
      op: 'select' | 'insert' | 'update' | null;
      filters: Array<{ col: string; val: any; kind: 'eq' | 'ilike' }>;
      payload: any;
    } = {
      op: null,
      filters: [],
      payload: null,
    };

    const applyFilters = (rows: Contact[]) =>
      rows.filter(r =>
        state.filters.every(f => {
          const cell = String((r as any)[f.col] ?? '');
          if (f.kind === 'ilike') return cell.toLowerCase() === String(f.val).toLowerCase();
          return (r as any)[f.col] === f.val;
        })
      );

    const builder: any = {
      select: () => {
        if (!state.op) state.op = 'select';
        return builder;
      },
      insert: (payload: any) => {
        state.op = 'insert';
        state.payload = payload;
        return builder;
      },
      update: (payload: any) => {
        state.op = 'update';
        state.payload = payload;
        return builder;
      },
      eq: (col: string, val: any) => {
        state.filters.push({ col, val, kind: 'eq' });
        return builder;
      },
      ilike: (col: string, val: any) => {
        state.filters.push({ col, val, kind: 'ilike' });
        return builder;
      },
      order: () => builder,
      limit: () => builder,
      maybeSingle: async () => {
        if (state.op === 'update') {
          const matched = applyFilters(mockDbRows);
          if (matched.length === 0) return { data: null, error: null };
          const updated = { ...matched[0], ...state.payload };
          mockDbRows = mockDbRows.map(r => (r.id === updated.id ? updated : r));
          return { data: updated, error: null };
        }
        const matched = applyFilters(mockDbRows);
        return { data: matched[0] ?? null, error: null };
      },
      single: async () => {
        if (state.op === 'insert') {
          if (mockFailInsert) {
            return { data: null, error: { message: 'Network error', code: '500' } };
          }
          const dup = mockDbRows.find(
            r =>
              r.vendor_id === state.payload.vendor_id &&
              r.name === state.payload.name &&
              r.type === state.payload.type
          );
          if (dup) {
            return { data: null, error: { message: 'duplicate key', code: '23505' } };
          }
          const created: Contact = {
            id: `db-${mockDbRows.length + 1}`,
            vendor_id: state.payload.vendor_id,
            name: state.payload.name,
            phone: state.payload.phone ?? null,
            type: state.payload.type,
            created_at: '2026-12-08T00:00:00Z',
            updated_at: '2026-12-08T00:00:00Z',
          };
          mockDbRows.push(created);
          return { data: created, error: null };
        }
        if (state.op === 'update') {
          const matched = applyFilters(mockDbRows);
          if (matched.length === 0) return { data: null, error: { message: 'Not found' } };
          const updated = { ...matched[0], ...state.payload };
          mockDbRows = mockDbRows.map(r => (r.id === updated.id ? updated : r));
          return { data: updated, error: null };
        }
        const matched = applyFilters(mockDbRows);
        return { data: matched[0] ?? null, error: null };
      },
      then: (resolve: any) => {
        const matched = applyFilters(mockDbRows);
        resolve({ data: matched, error: null });
      },
    };
    return builder;
  };

  return {
    supabase: {
      from: () => createQueryBuilder(),
    },
  };
});

import { useContacts } from './useContacts';

function mountHook(userId: string | undefined) {
  let latest!: ReturnType<typeof useContacts>;
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root;

  function TestComponent({ uid }: { uid: string | undefined }) {
    latest = useContacts(uid);
    return null;
  }

  act(() => {
    root = createRoot(container);
    root.render(React.createElement(TestComponent, { uid: userId }));
  });

  return {
    get current() {
      return latest;
    },
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await act(async () => {
      await new Promise(r => setTimeout(r, 15));
    });
  }
}

describe('useContacts persistence & sync', () => {
  const userId = 'vendor-123';

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    mockDbRows = [];
    mockFailInsert = false;
    localStorage.clear();
  });

  it('saves new client name and phone to Supabase and localStorage and keeps them even after reload', async () => {
    const hook = mountHook(userId);
    await waitUntil(() => hook.current.loaded);

    await act(async () => {
      await hook.current.upsertContact('Carlos Perez', '3001234567', 'client');
    });

    expect(hook.current.clients).toHaveLength(1);
    expect(hook.current.clients[0]).toMatchObject({
      name: 'Carlos Perez',
      phone: '3001234567',
      type: 'client',
    });
    expect(mockDbRows).toHaveLength(1);

    hook.unmount();
    const reloaded = mountHook(userId);
    await waitUntil(() => reloaded.current.loaded);

    expect(reloaded.current.clients).toHaveLength(1);
    expect(reloaded.current.clients[0].phone).toBe('3001234567');
    reloaded.unmount();
  });

  it('preserves local contacts if cloud insert failed previously and retries syncing on next load', async () => {
    mockFailInsert = true;
    const hook = mountHook(userId);
    await waitUntil(() => hook.current.loaded);

    await act(async () => {
      await hook.current.upsertContact('Ana Maria', '3119998877', 'client');
    });

    expect(hook.current.clients).toHaveLength(1);
    expect(hook.current.clients[0].id.startsWith('local_')).toBe(true);
    expect(mockDbRows).toHaveLength(0);

    hook.unmount();
    mockFailInsert = false;
    const reloaded = mountHook(userId);
    await waitUntil(() => reloaded.current.loaded && mockDbRows.length === 1);

    expect(reloaded.current.clients).toHaveLength(1);
    expect(reloaded.current.clients[0].name).toBe('Ana Maria');
    expect(reloaded.current.clients[0].phone).toBe('3119998877');
    expect(reloaded.current.clients[0].id.startsWith('db-')).toBe(true);
    reloaded.unmount();
  });

  it('never overwrites an existing client phone with null when re-upserted without phone', async () => {
    mockDbRows = [
      {
        id: 'db-1',
        vendor_id: userId,
        name: 'Camila',
        phone: '3205550000',
        type: 'client',
        created_at: '2026-05-01T00:00:00Z',
        updated_at: '2026-05-01T00:00:00Z',
      },
    ];

    const hook = mountHook(userId);
    await waitUntil(() => hook.current.loaded);

    await act(async () => {
      await hook.current.upsertContact('camila', null, 'client');
    });

    expect(hook.current.clients[0].phone).toBe('3205550000');
    expect(mockDbRows[0].phone).toBe('3205550000');
    hook.unmount();
  });

  it('syncContactsBatch backfills missing clients and fills empty phones from existing records', async () => {
    mockDbRows = [
      {
        id: 'db-1',
        vendor_id: userId,
        name: 'Luisa',
        phone: null,
        type: 'client',
        created_at: '2026-05-01T00:00:00Z',
        updated_at: '2026-05-01T00:00:00Z',
      },
    ];

    const hook = mountHook(userId);
    await waitUntil(() => hook.current.loaded);

    await act(async () => {
      await hook.current.syncContactsBatch([
        { name: 'Luisa', phone: '3154443322', type: 'client' },
        { name: 'Sebastian', phone: '3017776655', type: 'client' },
        { name: 'Sebastian', phone: null, type: 'client' },
      ]);
    });

    expect(hook.current.clients).toHaveLength(2);
    expect(hook.current.findContact('Luisa', 'client')?.phone).toBe('3154443322');
    expect(hook.current.findContact('Sebastian', 'client')?.phone).toBe('3017776655');
    expect(mockDbRows).toHaveLength(2);
    hook.unmount();
  });
});

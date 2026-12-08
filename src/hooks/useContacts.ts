import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { supabase } from '@/lib/supabase';
import { Contact } from '@/types/contact';

const LOCAL_ID_PREFIX = 'local_';

function normalizeKey(name: string, type: 'client' | 'provider') {
  return `${type}::${name.trim().toLowerCase()}`;
}

function readLocalContacts(userId: string): Contact[] {
  try {
    const cached = localStorage.getItem(`contacts_${userId}`);
    if (!cached) return [];
    const parsed = JSON.parse(cached);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    console.error('Error parsing local contacts', e);
    return [];
  }
}

function writeLocalContacts(userId: string, list: Contact[]) {
  try {
    localStorage.setItem(`contacts_${userId}`, JSON.stringify(list));
  } catch (e) {
    console.error('Error saving local contacts', e);
  }
}

function sortContacts(list: Contact[]): Contact[] {
  return [...list].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Hook para gestionar contactos persistentes.
 * Los contactos NUNCA se borran - se acumulan para autocompletado futuro.
 */
export function useContacts(userId: string | undefined) {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [loaded, setLoaded] = useState(false);
  const contactsRef = useRef<Contact[]>([]);
  const inFlightRef = useRef<Map<string, Promise<void>>>(new Map());

  const updateContactsState = useCallback(
    (updater: (prev: Contact[]) => Contact[]) => {
      const next = sortContacts(updater(contactsRef.current));
      contactsRef.current = next;
      setContacts(next);
      if (userId) {
        writeLocalContacts(userId, next);
      }
      return next;
    },
    [userId]
  );

  // Cargar contactos al iniciar y fusionar con cualquier respaldo local pendiente
  useEffect(() => {
    if (!userId) {
      contactsRef.current = [];
      setContacts([]);
      setLoaded(false);
      return;
    }

    let cancelled = false;

    const loadContacts = async () => {
      // 1. Cargar desde localStorage como respaldo rápido/offline
      const localCached = readLocalContacts(userId);
      if (localCached.length > 0 && !cancelled) {
        contactsRef.current = sortContacts(localCached);
        setContacts(contactsRef.current);
      }

      // 2. Cargar desde Supabase
      const { data, error } = await supabase
        .from('contacts')
        .select('*')
        .eq('vendor_id', userId)
        .order('name', { ascending: true });

      if (cancelled) return;

      if (!error && data) {
        // Fusionar datos de Supabase con contactos locales que aún no estén en la nube
        const cloudByKey = new Map<string, Contact>();
        for (const row of data as Contact[]) {
          cloudByKey.set(normalizeKey(row.name, row.type), row);
        }

        const pendingToUpload: Array<{ name: string; phone: string | null; type: 'client' | 'provider'; existingCloud?: Contact }> = [];

        for (const localItem of localCached) {
          if (!localItem?.name?.trim()) continue;
          const key = normalizeKey(localItem.name, localItem.type);
          const cloudMatch = cloudByKey.get(key);

          if (!cloudMatch) {
            cloudByKey.set(key, localItem);
            pendingToUpload.push({
              name: localItem.name.trim(),
              phone: localItem.phone?.trim() || null,
              type: localItem.type,
            });
          } else if (localItem.phone?.trim() && !cloudMatch.phone?.trim()) {
            // Si el local tiene teléfono y en la nube está vacío, conservarlo y subirlo
            const updatedCloud = { ...cloudMatch, phone: localItem.phone.trim() };
            cloudByKey.set(key, updatedCloud);
            pendingToUpload.push({
              name: cloudMatch.name,
              phone: localItem.phone.trim(),
              type: cloudMatch.type,
              existingCloud: cloudMatch,
            });
          }
        }

        const merged = sortContacts(Array.from(cloudByKey.values()));
        contactsRef.current = merged;
        setContacts(merged);
        writeLocalContacts(userId, merged);

        // Reintentar subir en segundo plano los contactos pendientes
        for (const pending of pendingToUpload) {
          try {
            if (pending.existingCloud) {
              const { data: updated, error: upErr } = await supabase
                .from('contacts')
                .update({ phone: pending.phone, updated_at: new Date().toISOString() })
                .eq('id', pending.existingCloud.id)
                .select()
                .single();
              if (!upErr && updated && !cancelled) {
                updateContactsState(prev =>
                  prev.map(c => (c.id === pending.existingCloud!.id ? (updated as Contact) : c))
                );
              }
            } else {
              const { data: inserted, error: insErr } = await supabase
                .from('contacts')
                .insert({
                  vendor_id: userId,
                  name: pending.name,
                  phone: pending.phone,
                  type: pending.type,
                })
                .select()
                .single();
              if (!insErr && inserted && !cancelled) {
                const targetKey = normalizeKey(pending.name, pending.type);
                updateContactsState(prev =>
                  prev.map(c =>
                    normalizeKey(c.name, c.type) === targetKey ? (inserted as Contact) : c
                  )
                );
              }
            }
          } catch (syncErr) {
            console.error('Error sincronizando contacto pendiente:', syncErr);
          }
        }
      } else if (error) {
        console.error('Error loading contacts from Supabase (fallback to local):', error);
      }

      if (!cancelled) {
        setLoaded(true);
      }
    };

    loadContacts();
    return () => {
      cancelled = true;
    };
  }, [userId, updateContactsState]);

  // Filtrar por tipo
  const clients = useMemo(() => contacts.filter(c => c.type === 'client'), [contacts]);
  const providers = useMemo(() => contacts.filter(c => c.type === 'provider'), [contacts]);

  /**
   * Busca un contacto existente en Supabase por vendor, tipo y nombre.
   */
  const findRemoteContact = useCallback(
    async (trimmedName: string, type: 'client' | 'provider'): Promise<Contact | null> => {
      if (!userId) return null;

      // 1. Coincidencia exacta
      const { data: exact } = await supabase
        .from('contacts')
        .select('*')
        .eq('vendor_id', userId)
        .eq('type', type)
        .eq('name', trimmedName)
        .maybeSingle();

      if (exact) return exact as Contact;

      // 2. Coincidencia sin distinción de mayúsculas/minúsculas (si no contiene comodines LIKE)
      if (!/[%_*]/.test(trimmedName)) {
        const { data: caseMatches } = await supabase
          .from('contacts')
          .select('*')
          .eq('vendor_id', userId)
          .eq('type', type)
          .ilike('name', trimmedName)
          .limit(1);

        if (caseMatches && caseMatches.length > 0) {
          return caseMatches[0] as Contact;
        }
      }

      return null;
    },
    [userId]
  );

  /**
   * Guarda o actualiza un contacto.
   * Si ya existe (mismo nombre + tipo), actualiza el teléfono (nunca borra un teléfono existente con null).
   * Si no existe, lo crea y lo respalda localmente.
   */
  const upsertContact = useCallback(
    async (name: string, phone: string | null, type: 'client' | 'provider') => {
      if (!userId || !name || !name.trim()) return;

      const trimmedName = name.trim();
      const trimmedPhone = phone?.trim() || null;
      const key = normalizeKey(trimmedName, type);

      // Serializar operaciones concurrentes sobre el mismo contacto
      const prevTask = inFlightRef.current.get(key) || Promise.resolve();

      const task = prevTask.then(async () => {
        const existing = contactsRef.current.find(
          c => normalizeKey(c.name, c.type) === key
        );
        const isLocalOnly = existing?.id.startsWith(LOCAL_ID_PREFIX);

        // Si ya existe sincronizado en la nube y el teléfono no cambia (o viene vacío), no hacer nada
        if (existing && !isLocalOnly && (!trimmedPhone || existing.phone === trimmedPhone)) {
          return;
        }

        const now = new Date().toISOString();
        const optimisticPhone = trimmedPhone || existing?.phone || null;

        // Actualización optimista inmediata en estado + localStorage
        const tempId = existing?.id || `${LOCAL_ID_PREFIX}${crypto.randomUUID()}`;
        if (existing) {
          if (optimisticPhone !== existing.phone) {
            updateContactsState(prev =>
              prev.map(c =>
                c.id === existing.id ? { ...c, phone: optimisticPhone, updated_at: now } : c
              )
            );
          }
        } else {
          const newContact: Contact = {
            id: tempId,
            vendor_id: userId,
            name: trimmedName,
            phone: trimmedPhone,
            type,
            created_at: now,
            updated_at: now,
          };
          updateContactsState(prev => [...prev, newContact]);
        }

        try {
          if (existing && !isLocalOnly) {
            // Actualizar registro real en Supabase
            const { data: updated, error: updateErr } = await supabase
              .from('contacts')
              .update({ phone: optimisticPhone, updated_at: now })
              .eq('id', existing.id)
              .select()
              .maybeSingle();

            if (!updateErr && updated) {
              updateContactsState(prev =>
                prev.map(c => (c.id === existing.id ? (updated as Contact) : c))
              );
              return;
            }
          }

          // Buscar en la BD por si ya existe (o si era localOnly)
          const remote = await findRemoteContact(trimmedName, type);
          if (remote) {
            const finalPhone = trimmedPhone || remote.phone || null;
            if (finalPhone !== remote.phone) {
              const { data: updated, error: updateErr } = await supabase
                .from('contacts')
                .update({ phone: finalPhone, updated_at: now })
                .eq('id', remote.id)
                .select()
                .single();

              const resolved = !updateErr && updated ? (updated as Contact) : { ...remote, phone: finalPhone };
              updateContactsState(prev =>
                prev.map(c => (normalizeKey(c.name, c.type) === key ? resolved : c))
              );
            } else {
              updateContactsState(prev =>
                prev.map(c => (normalizeKey(c.name, c.type) === key ? remote : c))
              );
            }
            return;
          }

          // Insertar nuevo contacto en Supabase
          const { data: inserted, error: insertErr } = await supabase
            .from('contacts')
            .insert({
              vendor_id: userId,
              name: trimmedName,
              phone: optimisticPhone,
              type,
            })
            .select()
            .single();

          if (!insertErr && inserted) {
            updateContactsState(prev =>
              prev.map(c => (normalizeKey(c.name, c.type) === key ? (inserted as Contact) : c))
            );
          } else if (insertErr?.code === '23505') {
            // Conflicto de unicidad: recuperar registro existente y actualizar teléfono si aplica
            const afterConflict = await findRemoteContact(trimmedName, type);
            if (afterConflict) {
              const finalPhone = trimmedPhone || afterConflict.phone || null;
              if (finalPhone !== afterConflict.phone) {
                const { data: updated } = await supabase
                  .from('contacts')
                  .update({ phone: finalPhone, updated_at: now })
                  .eq('id', afterConflict.id)
                  .select()
                  .single();
                const resolved = (updated as Contact) || { ...afterConflict, phone: finalPhone };
                updateContactsState(prev =>
                  prev.map(c => (normalizeKey(c.name, c.type) === key ? resolved : c))
                );
              } else {
                updateContactsState(prev =>
                  prev.map(c => (normalizeKey(c.name, c.type) === key ? afterConflict : c))
                );
              }
            }
          } else if (insertErr) {
            console.error('Error guardando contacto en Supabase:', insertErr);
          }
        } catch (err) {
          console.error('Error inesperado en upsertContact:', err);
        }
      });

      const tracked = task.finally(() => {
        if (inFlightRef.current.get(key) === tracked) {
          inFlightRef.current.delete(key);
        }
      });
      inFlightRef.current.set(key, tracked);
      await tracked;
    },
    [userId, findRemoteContact, updateContactsState]
  );

  /**
   * Sincroniza en lote una lista de clientes/proveedores hacia contactos persistentes.
   * Útil para respaldar clientes existentes, importaciones de Excel o antes de borrar suscripciones.
   */
  const syncContactsBatch = useCallback(
    async (items: Array<{ name: string; phone?: string | null; type: 'client' | 'provider' }>) => {
      if (!userId || items.length === 0) return;

      // Deduplicar priorizando entradas que sí tengan teléfono
      const deduped = new Map<string, { name: string; phone: string | null; type: 'client' | 'provider' }>();
      for (const item of items) {
        const trimmedName = item.name?.trim();
        if (!trimmedName) continue;
        const trimmedPhone = item.phone?.trim() || null;
        const key = normalizeKey(trimmedName, item.type);
        const prev = deduped.get(key);
        if (!prev || (!prev.phone && trimmedPhone)) {
          deduped.set(key, { name: trimmedName, phone: trimmedPhone, type: item.type });
        }
      }

      for (const [key, item] of deduped.entries()) {
        const existing = contactsRef.current.find(c => normalizeKey(c.name, c.type) === key);
        const isLocalOnly = existing?.id.startsWith(LOCAL_ID_PREFIX);
        const needsInsert = !existing || isLocalOnly;
        const needsPhoneFill = existing && !existing.phone && !!item.phone;

        if (needsInsert || needsPhoneFill) {
          await upsertContact(item.name, item.phone, item.type);
        }
      }
    },
    [userId, upsertContact]
  );

  /**
   * Busca contactos por nombre o teléfono (fuzzy match).
   * Retorna los que empiecen con el texto o lo contengan.
   */
  const searchContacts = useCallback(
    (query: string, type: 'client' | 'provider') => {
      const list = contacts.filter(c => c.type === type);
      if (!query || !query.trim()) return list;
      const q = query.trim().toLowerCase();
      const filtered = list.filter(
        c => c.name.toLowerCase().includes(q) || (c.phone || '').toLowerCase().includes(q)
      );
      return filtered.sort((a, b) => {
        const aStarts = a.name.toLowerCase().startsWith(q) ? 0 : 1;
        const bStarts = b.name.toLowerCase().startsWith(q) ? 0 : 1;
        return aStarts - bStarts || a.name.localeCompare(b.name);
      });
    },
    [contacts]
  );

  /**
   * Busca un contacto exacto por nombre.
   */
  const findContact = useCallback(
    (name: string, type: 'client' | 'provider') => {
      if (!name) return null;
      return (
        contacts.find(c => c.type === type && c.name.trim().toLowerCase() === name.trim().toLowerCase()) ||
        null
      );
    },
    [contacts]
  );

  return {
    contacts,
    clients,
    providers,
    loaded,
    upsertContact,
    syncContactsBatch,
    searchContacts,
    findContact,
  };
}

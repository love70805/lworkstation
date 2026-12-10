import { useEffect, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { getActiveMemberContext, listLedgerSummaries } from '../data/database';
import { readLedgerScopeRows } from '../data/repositories/ledgerReadCache';
import { workspaceLedgerQuery } from './workspaceNavigation';
import { readTrendCheckpoint, saveTrendCheckpoint } from './trendNavigation';

export function useWorkspaceLedgerScope(listedLedgers, { home = false } = {}) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const search = params.toString();
  const [revision, setRevision] = useState(0);
  const [changing, setChanging] = useState(false);
  const generation = useRef(0);
  const pendingSelection = useRef(null);
  useEffect(() => {
    generation.current++;
    pendingSelection.current = null;
    setChanging(false);
  }, [search]);
  useEffect(() => () => { generation.current++; }, []);
  const result = useLiveQuery(async () => {
    // The ledger page supplies its live list. Leave the URL alone until it arrives.
    if (listedLedgers === null) return null;
    try {
      const member = await getActiveMemberContext();
      const ledgers = (listedLedgers ?? await listLedgerSummaries()).filter(item => item.workspaceId === member.workspaceId);
      const requestedId = new URLSearchParams(search).get('ledger');
      const requested = ledgers.find(item => item.id === requestedId);
      if (requestedId && !requested) return { search, listedLedgers, workspaceId: member.workspaceId, ledgers, error: '指定账本不存在或不属于当前工作区，请重新选择账本。' };
      const remembered = home && !requested && readTrendCheckpoint('home-month:' + member.workspaceId, member.workspaceId);
      const selected = requested || (remembered && ledgers.find(item => item.id === remembered.ledgerId)) || ledgers[0] || null;
      // Home derives its legend from the chart (including dispatch-only stores).
      // Only the ledger selector needs the raw store/supplier combinations.
      const rows = selected && !home ? await readLedgerScopeRows(member.workspaceId, selected.id) : [];
      if ((await getActiveMemberContext()).workspaceId !== member.workspaceId) return null;
      const query = !selected ? new URLSearchParams() : home ? new URLSearchParams({ ledger: selected.id })
        : workspaceLedgerQuery(selected.id, search, rows, Boolean(requested), { workspaceId: member.workspaceId });
      return { search, listedLedgers, workspaceId: member.workspaceId, ledgers, selected, stores: [...new Set(rows.map(row => row.store).filter(Boolean))].sort(),
        store: query.get('store') || 'all', query: query.toString(), routeQuery: home && !requested ? '' : query.toString() };
    } catch (error) { return { search, listedLedgers, error: error.message }; }
  }, [search, revision, listedLedgers, home], null);
  const ready = result?.search === search && result?.listedLedgers === listedLedgers;
  useEffect(() => {
    if (!ready || result.error) return;
    if (home && result.routeQuery && result.selected) {
      saveTrendCheckpoint('home-month:' + result.workspaceId, result.workspaceId, { ledgerId: result.selected.id });
    }
    if (result.routeQuery !== search) setParams(result.routeQuery, { replace: true, state: location.state });
  }, [ready, result, search, setParams, home, location.state]);
  async function change(field, value) {
    if (!ready || result.error) return;
    const token = ++generation.current;
    setChanging(true);
    if (pendingSelection.current?.search !== search) pendingSelection.current = { search, params: new URLSearchParams(result.query) };
    pendingSelection.current.params.set(field, value);
    try {
      let next = new URLSearchParams(pendingSelection.current.params);
      const targetId = next.get('ledger');
      if (targetId !== result.selected?.id) {
        if (!result.ledgers.some(ledger => ledger.id === targetId)) throw new Error('指定账本不存在或不属于当前工作区，请重新选择账本。');
        const rows = await readLedgerScopeRows(result.workspaceId, targetId, { strict: true });
        if (token !== generation.current) return;
        // The URL still names the source ledger until its supplier reference has
        // been validated and rebound against the selected month's actual rows.
        next.set('ledger', result.selected.id);
        next = workspaceLedgerQuery(targetId, next, rows, true, { workspaceId: result.workspaceId });
      }
      const member = await getActiveMemberContext();
      if (token !== generation.current) return;
      if (member.workspaceId !== result.workspaceId || next.toString() === search) {
        pendingSelection.current = null;
        setChanging(false);
        return;
      }
      // Keep the overview unavailable until the router commits the new scope.
      setParams(next);
    } catch (error) {
      if (token !== generation.current) return;
      pendingSelection.current = null;
      setChanging(false);
      throw error;
    }
  }
  return { ready, changing, context: ready ? result : null, change, retry: () => setRevision(value => value + 1) };
}

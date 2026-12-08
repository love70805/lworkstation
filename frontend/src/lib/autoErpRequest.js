import { buildLedgerErpCostRequest } from "./erpRequest";

export function erpRequestScopeKey({ ledger, platformSkcs, expectedSkus, ledgerVersion = null }) {
  return JSON.stringify([ledger?.workspaceId, ledger?.id, ledger?.period ?? null,
    (platformSkcs ?? []).map((item) => String(item.platformSkc ?? item).normalize("NFKC").trim().toUpperCase()).sort(),
    (expectedSkus ?? []).map((item) => [item.platformSku, item.platformSkc, item.store ?? '']).sort(), ledgerVersion,
  ]);
}

const chains = new Map();
export function ensureAutoErpRequest(input, { latest, save, register, prepareHistory, isCurrent = () => true, now = () => Date.now(), activeRequest = null, rejectedRequestId = null }) {
  const key = `${input.ledger.workspaceId}:${input.ledger.id}`;
  const previous = chains.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(async () => {
    if (!isCurrent()) return null;
    const existing = activeRequest?.id !== rejectedRequestId ? activeRequest ?? await latest(input.ledger.id) : await latest(input.ledger.id);
    if (!isCurrent()) return null;
    const sameScope = existing && erpRequestScopeKey({ ...existing, ledger: input.ledger }) === erpRequestScopeKey(input);
    const reusable = sameScope && existing.id !== rejectedRequestId && (existing.ledgerPeriod ?? null) === (input.ledger.period ?? null)
      && (activeRequest || (!prepareHistory || existing.historyRecoveryVersion === 1) && now() - Date.parse(existing.requestedAt) < 90 * 60 * 1000);
    const freshRequest = async previousId => ({ ...buildLedgerErpCostRequest(input), supersedesRequestId: previousId,
      ...(prepareHistory ? { historyRecoveryVersion: 1, historyMappings: await prepareHistory({ ledgerId: input.ledger.id, expectedSkus: input.expectedSkus }) } : {}) });
    let request = { ...(reusable ? existing : await freshRequest(existing?.id ?? null)), replaceLedgerScope: true };
    if (!isCurrent()) return null;
    await save(request);
    if (!isCurrent()) return null;
    let response = await register({ request, expectedSkus: input.expectedSkus });
    if (!response?.accepted) throw new Error("本机服务尚未确认登记请求");
    if (!isCurrent()) { await register({ request: { ...request, cancel: true, replaceLedgerScope: false } }); return null; }
    if (response.status && response.status !== "registered") {
      request = { ...await freshRequest(request.id), replaceLedgerScope: true };
      if (!isCurrent()) return null;
      await save(request);
      if (!isCurrent()) return null;
      response = await register({ request, expectedSkus: input.expectedSkus });
      if (!response?.accepted || (response.status && response.status !== "registered")) throw new Error("ERP 请求未能续期");
      if (!isCurrent()) { await register({ request: { ...request, cancel: true, replaceLedgerScope: false } }); return null; }
    }
    return request;
  });
  chains.set(key, run);
  void run.finally(() => { if (chains.get(key) === run) chains.delete(key); }).catch(() => {});
  return run;
}

export function cancelAutoErpRequest(ledger, { request: ownedRequest, latest, register, isCurrent = () => true }) {
  const key = `${ledger.workspaceId}:${ledger.id}`;
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const request = ownedRequest ?? await latest(ledger.id);
    if (isCurrent() && request?.workspaceId === ledger.workspaceId && request.ledgerId === ledger.id)
      return register({ request: { ...request, cancel: true, replaceLedgerScope: !ownedRequest } });
    return null;
  });
  chains.set(key, run);
  void run.finally(() => { if (chains.get(key) === run) chains.delete(key); }).catch(() => {});
  return run;
}

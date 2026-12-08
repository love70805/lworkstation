import { describe, it, expect, vi } from "vitest";
import { ensureAutoErpRequest, cancelAutoErpRequest } from "./autoErpRequest";

const input = () => ({ ledger: { id: crypto.randomUUID(), workspaceId: "W", period: "2026-08" }, platformSkcs: ["A", "B"], expectedSkus: [{ platformSku: "SKU", platformSkc: "A" }] });
function dependencies() {
  let saved;
  return { latest: vi.fn(async () => saved), save: vi.fn(async (request) => { saved = request; }), register: vi.fn(async () => ({ accepted: true, status: "registered" })) };
}
describe("automatic ERP request lifecycle", () => {
  it('replaces a desktop-rejected request once even if cancellation was not acknowledged', async () => {
    const scope=input(),deps=dependencies();
    const old=await ensureAutoErpRequest(scope,deps);
    const fresh=await ensureAutoErpRequest(scope,{...deps,rejectedRequestId:old.id,activeRequest:old});
    expect(fresh.id).not.toBe(old.id);expect(fresh.supersedesRequestId).toBe(old.id);
    const repeated=await ensureAutoErpRequest(scope,{...deps,rejectedRequestId:old.id,activeRequest:old});
    expect(repeated.id).toBe(fresh.id);
  });
  it('binds historical read hints once without replacing an active legacy task', async () => {
    const scope = input(), deps = dependencies();
    const old = await ensureAutoErpRequest(scope, deps);
    const prepareHistory = vi.fn(async () => [{ platformSku: 'SKU', platformSkc: 'A', warehouseSku: 'WH' }]);
    const active = await ensureAutoErpRequest(scope, { ...deps, prepareHistory, activeRequest: old });
    expect(active.id).toBe(old.id); expect(prepareHistory).not.toHaveBeenCalled();
    const current = await ensureAutoErpRequest(scope, { ...deps, prepareHistory });
    expect(current.id).not.toBe(old.id);
    expect(current).toMatchObject({ historyRecoveryVersion: 1, historyMappings: [{ warehouseSku: 'WH' }] });
    expect((await ensureAutoErpRequest(scope, { ...deps, prepareHistory })).id).toBe(current.id);
    expect(prepareHistory).toHaveBeenCalledOnce();
  });
  it('does not register a stale scope after historical hints finish loading', async () => {
    const scope = input(), deps = dependencies(); let current = true;
    const result = await ensureAutoErpRequest(scope, { ...deps, isCurrent: () => current,
      prepareHistory: async () => { current = false; return []; } });
    expect(result).toBeNull(); expect(deps.save).not.toHaveBeenCalled(); expect(deps.register).not.toHaveBeenCalled();
  });
  it('keeps a long-running request identity but replaces it for a new import version', async () => {
    const scope = { ...input(), ledgerVersion: 'import-A' }; const deps = dependencies();
    const a = await ensureAutoErpRequest(scope, deps);
    const b = await ensureAutoErpRequest(scope, { ...deps, activeRequest: a, now: () => Date.now() + 4 * 60 * 60 * 1000 });
    expect(b.id).toBe(a.id);
    const c = await ensureAutoErpRequest({ ...scope, ledgerVersion: 'import-B' }, deps);
    expect(c.id).not.toBe(a.id);
  });
  it("replaces a recent legacy request without a trusted ledger month", async () => {
    const scope = input(); const deps = dependencies();
    const old = await ensureAutoErpRequest(scope, deps);
    await deps.save({ ...old, ledgerPeriod: undefined });
    const fresh = await ensureAutoErpRequest(scope, deps);
    expect(fresh.id).not.toBe(old.id);
    expect(fresh).toMatchObject({ ledgerPeriod: "2026-08", supersedesRequestId: old.id, replaceLedgerScope: true });
    expect(deps.register.mock.calls.at(-1)[0].request.ledgerPeriod).toBe("2026-08");
  });
  it("serializes duplicate mounts and reuses one request", async () => {
    const scope = input(); const deps = dependencies();
    const [a, b] = await Promise.all([ensureAutoErpRequest(scope, deps), ensureAutoErpRequest(scope, deps)]);
    expect(a.id).toBe(b.id);
  });
  it("supersedes a changed scope and renews terminal requests", async () => {
    const scope = input(); const deps = dependencies();
    const a = await ensureAutoErpRequest(scope, deps);
    const b = await ensureAutoErpRequest({ ...scope, platformSkcs: ["A"] }, deps);
    expect(b.supersedesRequestId).toBe(a.id);
    deps.register.mockResolvedValueOnce({ accepted: true, status: "expired" });
    const c = await ensureAutoErpRequest({ ...scope, platformSkcs: ["A"] }, deps);
    expect(c.id).not.toBe(b.id);
  });
  it("cancels an in-flight stale acknowledgement before allowing the next scope", async () => {
    const scope = input(); const deps = dependencies(); let current = true;
    deps.register.mockImplementationOnce(async () => { current = false; return { accepted: true }; });
    expect(await ensureAutoErpRequest(scope, { ...deps, isCurrent: () => current })).toBeNull();
    expect(deps.register.mock.calls.at(-1)[0].request).toMatchObject({cancel:true,replaceLedgerScope:false});
  });
  it('releases only its own registration when a newer request exists on the same ledger', async () => {
    const scope = input(), deps = dependencies();
    const owned = await ensureAutoErpRequest(scope,deps);
    const other = {...owned,id:'newer-request'};
    await deps.save(other);
    deps.latest.mockClear();
    await cancelAutoErpRequest(scope.ledger,{...deps,request:owned});
    expect(deps.latest).not.toHaveBeenCalled();
    expect(deps.register.mock.calls.at(-1)[0].request).toMatchObject({id:owned.id,cancel:true,replaceLedgerScope:false});
    deps.register.mockClear();
    await cancelAutoErpRequest({...scope.ledger,id:'other-ledger'},{...deps,request:owned});
    expect(deps.register).not.toHaveBeenCalled();
  });
  it("cancels the previous ledger association explicitly", async () => {
    const scope = input(); const deps = dependencies();
    const a = await ensureAutoErpRequest(scope, deps);
    await cancelAutoErpRequest(scope.ledger, deps);
    expect(deps.register.mock.calls.at(-1)[0].request).toMatchObject({ id: a.id, workspaceId: "W", cancel: true });
  });
  it("never reports an unacknowledged registration as ready", async () => {
    const deps = dependencies(); deps.register.mockResolvedValue({ accepted: false });
    await expect(ensureAutoErpRequest(input(), deps)).rejects.toThrow("尚未确认");
  });
  it("replaces the remote ledger scope after an intermediate offline local request", async () => {
    const scope = input(); const deps = dependencies();
    const r1 = await ensureAutoErpRequest({ ...scope, platformSkcs: ["A", "B", "C"] }, deps);
    deps.register.mockRejectedValueOnce(new Error("offline"));
    await expect(ensureAutoErpRequest(scope, deps)).rejects.toThrow("offline");
    const r3 = await ensureAutoErpRequest({ ...scope, platformSkcs: ["A"] }, deps);
    expect(r3.supersedesRequestId).not.toBe(r1.id);
    expect(deps.register.mock.calls.at(-1)[0].request).toMatchObject({ id: r3.id, replaceLedgerScope: true, workspaceId: "W", ledgerId: scope.ledger.id });
    await cancelAutoErpRequest(scope.ledger, deps);
    expect(deps.register.mock.calls.at(-1)[0].request).toMatchObject({ cancel: true, replaceLedgerScope: true });
  });
});

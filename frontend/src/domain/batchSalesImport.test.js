import { expect, it } from "vitest";
import { compactSalesImportPlan, effectiveImportOptions, getSalesImportReplacementRows, planSalesImports, prepareSalesImportItems } from "./batchSalesImport";
import { createLedgerGroupKey, createLedgerSkuKey, summarizeLedgerRows } from "./ledgerImport";
import { PROCUREMENT } from "./procurementIdentity";
import { createSalesSourceCoverage } from "./selectionSalesLabels";
const sale = (skc, store="甲店") => { const row={store,platformSkc:skc,platformSku:`SKU-${skc}`,quantity:1,amount:1}; return {...row,groupKey:createLedgerGroupKey(row),skuKey:createLedgerSkuKey(row)}; };
const file = (patch={}) => ({itemId:"I",fileName:"synthetic.csv",fileHash:"H",storeName:"甲店",mapping:{platformSku:"SKU",platformSkc:"SKC"},rows:[sale("NEW")],summary:{errorCount:0,sourceRowCount:1},sourceCoverage:createSalesSourceCoverage({period:"2026-08",storeName:"甲店"}),...patch});
it('classifies legacy raw timestamp evidence against the requested new ledger month', async () => {
 const item = file({sourceCoverage:null, rows:[{...sale('NEW'),rawAddedAt:'2026-09-01 12:00:00'}]});
 const plan = await planSalesImports({existingRows:[], batches:[], items:[item], ledgerId:'L', period:'2026-08'});
 expect(plan.items[0].dateEvidence).toMatchObject({outOfPeriodRowCount:1, validDateRowCount:0});
});
it("normalizes declared coverage and keeps legacy imports unknown",()=>{
 expect(prepareSalesImportItems([file()],{period:"2026-08"})[0].sourceCoverage.scope).toBe("full_month");
 expect(prepareSalesImportItems([file({sourceCoverage:undefined})])[0].sourceCoverage).toBeNull();
 for(const patch of [{period:"2026-07"},{store:"乙店"},{version:2}]) expect(()=>prepareSalesImportItems([file({sourceCoverage:{...file().sourceCoverage,...patch}})],{period:"2026-08"})).toThrow();
});
it("binds completeness and replace mode into import idempotency and input signatures",()=>{
 expect(effectiveImportOptions(file())).not.toEqual(effectiveImportOptions(file({sourceCoverage:createSalesSourceCoverage({period:"2026-08",storeName:"甲店",scope:"partial"})})));
 expect(effectiveImportOptions(file())).not.toEqual(effectiveImportOptions(file({importMode:"replace_store_month"})));
});
it("does not expand deletion scope merely because an import declares a complete month",()=>{
 const rows=[sale("NEW"),sale("RETAIN"),sale("OTHER","乙店")];
 expect(getSalesImportReplacementRows(rows,[file()])).toEqual([rows[0]]);
});
it("requires full declared coverage for an explicit store-month replacement",async()=>{
 expect(()=>prepareSalesImportItems([file({importMode:"replace_store_month",sourceCoverage:null})])).toThrow();
 expect(()=>prepareSalesImportItems([file({importMode:"replace_store_month",sourceCoverage:createSalesSourceCoverage({period:"2026-08",storeName:"甲店",scope:"partial"})})])).toThrow();
});
it("previews absent old groups as removed only during an explicit store-month replacement",async()=>{
 const rows=[sale("NEW"),sale("REMOVED"),sale("OTHER","乙店")], incoming=file({importMode:"replace_store_month"});
 expect(getSalesImportReplacementRows(rows,[incoming])).toEqual(rows.slice(0,2));
 const plan=await planSalesImports({existingRows:rows,batches:[],items:[incoming],ledgerId:"L"});
 expect(plan.items[0]).toMatchObject({replacementScope:"store_month",removedGroupCount:1,replacedGroupCount:1});
 expect(plan.items[0].overlaps.find(group=>group.platformSkc==="REMOVED")).toMatchObject({removed:true,after:{rowCount:0,quantity:0}});
 expect(plan.requiresOverwrite).toBe(true);expect(plan.finalSummary.quantity).toBe(2);
});

it("does not skip an explicit whole-month replacement when unrelated appended groups changed its target",async()=>{
 const incoming=file({importMode:"replace_store_month"});
 const persisted=incoming.rows.map(row=>({...row,batchId:"B"}));
 const batch={...incoming,id:"B",store:incoming.storeName,status:"completed",validRowCount:incoming.rows.length};
 const plan=await planSalesImports({existingRows:[...persisted,sale("ADDED")],batches:[batch],items:[incoming],ledgerId:"L"});
 expect(plan.items[0]).toMatchObject({status:"ready",removedGroupCount:1});
 expect(plan.finalSummary.quantity).toBe(1);
});

it("validates every row against the normalized, case-sensitive supplier selection", () => {
  const period = "2026-08", supplierNumbers = ["A", "B"];
  const incoming = file({
    sourceCoverage: createSalesSourceCoverage({ period, storeName: "甲店", supplierNumbers }),
    filterOptions: { supplierNumbers },
    rows: [{ ...sale("NEW"), supplierNumber: " Ｂ " }, { ...sale("OLD"), supplierNumber: "A" }],
  });
  expect(prepareSalesImportItems([incoming], { period })[0].rows).toHaveLength(2);
  incoming.rows[1].supplierNumber = "a";
  expect(() => prepareSalesImportItems([incoming], { period, ownedRows: true })).toThrow("未选择货号");
});

it("keeps group, file, batch and retained ledger totals distinct with repeated orders", async () => {
  const first = file({ rows: [
    { ...sale("A"), amount: 1.239, orderId: "001" },
    { ...sale("B"), amount: 2.456, orderId: "001" },
    { ...sale("A"), isDeduction: true, deductionAmount: 0.019 },
  ] });
  const second = file({ itemId: "II", storeName: "乙店", fileHash: "H2",
    rows: [{ ...sale("C", "乙店"), orderId: "001" }] });
  const retained = { ...sale("D"), orderId: "002" };
  const input = { existingRows: [sale("A"), retained], batches: [], ledgerId: "L" };
  const plan = await planSalesImports({ ...input, items: [first, second] });
  expect(plan.items[0].overlaps[0].after).toMatchObject({ revenue: 1.239, penalty: 0.019, rowCount: 2 });
  expect(plan.items[0].additions[0].after).toMatchObject({ revenue: 2.456, penalty: 0, rowCount: 1 });
  expect(plan.items[0].summary).toEqual(summarizeLedgerRows(first.rows));
  expect(plan.summary).toEqual(summarizeLedgerRows([...first.rows, ...second.rows]));
  expect(plan.summary.realOrderCount).toBe(1);
  expect(plan.finalSummary).toEqual(summarizeLedgerRows([retained, ...first.rows, ...second.rows]));
  expect(plan.finalSummary.realOrderCount).toBe(2);
  const fresh = await planSalesImports({ ...input, existingRows: [], items: [first] });
  expect(fresh.finalSummary).toEqual(fresh.summary);
  expect(fresh.summary).toEqual(fresh.items[0].summary);
  expect(fresh.finalSummary).not.toBe(fresh.summary);
  expect(fresh.summary).not.toBe(fresh.items[0].summary);
});

it("previews procurement transactions separately when they share the same ledger SKU", async () => {
  const row = { ...sale("A"), sourceKind: PROCUREMENT, supplierNumber: "F" };
  row.groupKey = createLedgerGroupKey(row);
  const rows = [{ ...row, orderId: "1", amount: 1.23 }, { ...row, orderId: "2", amount: 4.56 }];
  const incoming = file({ sourceKind: PROCUREMENT, rows });
  const plan = await planSalesImports({ existingRows: [{ ...rows[0], amount: 6 }], batches: [], items: [incoming], ledgerId: "L" });
  expect(plan.items[0].overlaps[0].after.revenue).toBe(1.23);
  expect(plan.items[0].additions[0].after.revenue).toBe(4.56);
  expect(plan.finalSummary).toMatchObject({ skuLineCount: 1, realOrderCount: 2, revenue: 5.79 });
});

it("keeps legacy rows without import keys separate in per-group previews", async () => {
  const rows = [sale("A"), { ...sale("A"), amount: 3, groupKey: undefined }];
  const plan = await planSalesImports({ existingRows: [], batches: [], items: [file({ rows })], ledgerId: "L" });
  expect(plan.items[0].additions.map(entry => entry.after.revenue)).toEqual([1, 3]);
  expect(plan.finalSummary.revenue).toBe(4);
});

it("binds unusual source headers and ignores property order in staged and direct signatures", async () => {
  const signature = async raw => {
    const input = { existingRows: [], batches: [], items: [file({ rows: [{ ...sale("A"), raw }] })], ledgerId: "L" };
    const direct = await planSalesImports(input);
    const staged = await compactSalesImportPlan(input, async item => item);
    expect(staged.inputSignature).toBe(direct.inputSignature);
    return direct.inputSignature;
  };
  const original = await signature({ ["__proto__"]: 1, other: null, absent: undefined });
  expect(await signature({ other: null, ["__proto__"]: 1 })).toBe(original);
  expect(await signature({ other: null, ["__proto__"]: 2 })).not.toBe(original);
});

it('uses bounded cryptographic snapshots that still detect an interior row change across chunks',async()=>{
 const incoming=file({rows:Array.from({length:300},(_,index)=>sale('G'+index))});
 const before=await planSalesImports({existingRows:[],batches:[],items:[incoming],ledgerId:'L'});
 expect(before.inputSignature).toMatch(/^[a-f0-9]{64}$/);
 incoming.rows[129].amount=2;
 const after=await planSalesImports({existingRows:[],batches:[],items:[incoming],ledgerId:'L'});
 expect(after.inputSignature).not.toBe(before.inputSignature);
 expect(after.targetSignature).toBe(before.targetSignature);
});

it('produces exactly the full-source plan after releasing source objects, including duplicates and changed raw fields', async () => {
 const rows = Array.from({length:270},(_,i)=>({...sale('G'+(i%7)),id:'R'+i,batchId:'B',sourceRow:i+2,sourceAddedDate:'2026-08-02',rawAddedAt:'2026-08-02 23:59:59',quantity:0.000019,amount:0.019,orderId:'000000000000000000000000'+i,raw:{detail:'unchanged-'+i}}));
 rows[20] = {...rows[20],isDeduction:true,deductionAmount:0.019};
 rows[40] = {...rows[40],hasDirectPenalty:true,directPenalty:0.019,hasDirectUnitCost:true,directUnitCost:0.001};
 const incoming = file({rows:rows.map(({id,batchId,...row})=>row)});
 const batch = {...incoming,rows:undefined,id:'B',store:incoming.storeName,status:'completed',validRowCount:rows.length};
 for (const mode of ['append','replace_store_month']) for (const changed of [false,true]) {
  const item = structuredClone({...incoming,importMode:mode});
  if(changed) item.rows[129].raw.detail = 'changed-original-value';
  const input = {ledger:{period:'2026-08'},existingRows:[...rows,{...sale('RETAIN'),id:'retained',batchId:'OLD'}],batches:[{...batch,importMode:mode}],items:[item],ledgerId:'L',period:'2026-08'};
  const full = await planSalesImports(input);
  expect(await compactSalesImportPlan(structuredClone(input),async source=>source)).toEqual(full);
  expect(full.items[0].status).toBe(!changed && mode==='append' ? 'skipped_duplicate' : 'ready');
 }
});

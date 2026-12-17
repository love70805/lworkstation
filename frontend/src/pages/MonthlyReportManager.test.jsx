// @vitest-environment happy-dom
import {act} from 'react';
import {createRoot} from 'react-dom/client';
import {Simulate} from 'react-dom/test-utils';
import {afterEach,expect,it,vi} from 'vitest';
import {SupplementEditor,AdoptedDispatchNotice} from './MonthlyReportManager';
import {ToastProvider} from '../components/UI';
import {normalizeSupplementCandidate} from '../domain/monthlySupplements';
import {readSupportLog} from '../lib/supportLog';
const mock=vi.hoisted(()=>({preview:vi.fn(),adopt:vi.fn(),read:vi.fn()}));
vi.mock('../data/repositories/profitReportRepository',()=>({previewMonthlySupplement:mock.preview,adoptMonthlySupplement:mock.adopt}));
vi.mock('../lib/monthlySupplementImport',()=>({readSupplementWorkbook:mock.read}));
const base={ledger:{id:'L',workspaceId:'W',period:'2026-08'},stores:['甲'],adoptedRows:[]};
const source=(hash='NEW',cells=[['登记人','店铺','订单号','数量'],['甲人','甲','A',3],['乙人','甲','B',7]])=>({fileHash:hash,fileName:`2026年8月-${hash}.csv`,sheetName:'CSV',sourceFormat:'csv',headerRow:1,cells,sourceRows:cells.map((_,i)=>i+1),recordRows:cells.map((_,i)=>i+1)});
let root,container;
function check(input,state=base){return {candidate:normalizeSupplementCandidate(input,{ledger:state.ledger,stores:state.stores}),inputSignature:'signature',expectedBatchId:state.dispatch?.id??null};}
async function mount(state=base,kind='dispatch',fillMissing=false){
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;mock.preview.mockReset();mock.adopt.mockReset();mock.read.mockReset();
 mock.read.mockImplementation(async file=>file.sources??[source()]);mock.preview.mockImplementation(async input=>check(input,state));mock.adopt.mockResolvedValue({id:'saved'});
 container=document.createElement('div');document.body.append(container);root=createRoot(container);
 const close=vi.fn();await act(async()=>root.render(<ToastProvider><SupplementEditor state={state} kind={kind} fillMissing={fillMissing} onClose={close}/></ToastProvider>));return close;
}
const button=text=>[...container.querySelectorAll('button')].find(node=>node.textContent===text);
const field=text=>[...container.querySelectorAll('label')].find(node=>node.firstChild?.textContent===text)?.querySelector('input,select')??container.querySelector(`[aria-label="${text}"]`);
async function change(node,value){await act(async()=>Simulate.change(node,{target:{value}}));}
const supplier=code=>[...container.querySelectorAll('.report-supplier-option')].find(node=>node.textContent===code)?.querySelector('input');
async function toggle(code,checked){await act(async()=>Simulate.change(supplier(code),{target:{checked}}));}
async function upload(sources){await act(async()=>Simulate.change(container.querySelector('input[type=file]'),{target:{files:[{sources}]}}));}
afterEach(async()=>{if(root)await act(async()=>root.unmount());container?.remove();root=null;});
it('keeps blank distinct from zero and does not carry a top-up amount into whole-month replacement',async()=>{
 const state={...base,stores:['甲','乙'],deduction:{id:'K',coveredStores:['甲'],mode:'manual',revision:1,signedAmountExact:'3'}};
 await mount(state,'deduction',true);
 expect(field('来源方式').value).toBe('missing');
 expect(container.querySelectorAll('input[type=number]')).toHaveLength(1);
 expect(button('保存补录').disabled).toBe(true);
 await change(container.querySelector('input[type=number]'),'0');
 expect(mock.preview).toHaveBeenCalledWith(expect.objectContaining({appendMissingToId:'K',
   rows:[expect.objectContaining({store:'乙',signedAmountExact:'0'})]}));
 expect(button('保存补录').disabled).toBe(false);
 await change(field('来源方式'),'manual');
 const fields=[...container.querySelectorAll('input[type=number]')];
 expect(fields.map(input=>input.value)).toEqual(['','']);
 expect(button('导入并更新本月来源').disabled).toBe(true);
});
function disabledReason() {
 const submit=button('导入本月来源') || button('导入并更新本月来源');
 expect(submit.disabled).toBe(true);
 const reason=document.getElementById(submit.getAttribute('aria-describedby'));
 expect(submit.closest('.modal-footer').contains(reason)).toBe(true);
 return reason.textContent;
}
it('identifies a store error from the old sheet beside the button; only technical positions leave the editor',async()=>{
 const old={...source('OLD',[['登记人','店铺','订单号','SKU数量'],['甲人','ZX042','SENSITIVE',2]]),
   sourceFormat:'xlsx',fileName:'组内资料.xlsx',sheetName:'8月代发',sourceRows:[1,31],recordRows:[1,31]};
 const completed=source('NEW',[['完成日期','登记人','店铺','订单号','SKC 数量（件）'],['8/1','甲人','ZX042','SENSITIVE',2]]);
 await mount();
 expect(disabledReason()).toContain('请选择代发表');
 await upload([completed,old]);
 expect(disabledReason()).toContain('请选择登记人');
 await change(field('登记人'),'甲人');
 const reason=disabledReason();
 for(const text of ['店铺「ZX042」不在本月账本中','已完成采购代发','组内资料.xlsx','8月代发','第 31 行']) expect(reason).toContain(text);
 const events=readSupportLog().events;
 const blocked=events.at(-1);
 expect(blocked).toMatchObject({code:'store_missing',sourceIndex:2,sourceRow:31,quantityColumn:4,stage:'validate'});
 expect(container.querySelector('.modal-footer').textContent).toContain(blocked.caseId);
 expect(JSON.stringify(events)).not.toMatch(/ZX042|SENSITIVE|组内资料|甲人/);
 expect(button('导出排错日志')).toBeTruthy();
 expect(mock.preview).not.toHaveBeenCalled();
 const remove=container.querySelectorAll('.report-source-heading button')[1];
 await act(async()=>remove.click());
 expect(button('导入本月来源').disabled).toBe(false);
 expect(container.querySelector('.dispatch-import-status')).toBeNull();
 expect(mock.adopt).not.toHaveBeenCalled();
});
it('lists invalid rows and jumps to the details without submitting',async()=>{
 await mount();await upload([source('BAD',[['登记人','订单号','数量'],['甲人','A',-2],['甲人','B',1.4]])]);
 await change(field('登记人'),'甲人');
 expect(disabledReason()).toContain('2 行异常。数量须为非负整数');
 expect(disabledReason()).toContain('CSV 物理第 2 行');
 await act(async()=>button('查看异常行').click());
 expect(document.activeElement.textContent).toContain('第 3 行');
 expect(readSupportLog().events.at(-1).code).toBe('quantity_invalid');
 expect(mock.adopt).not.toHaveBeenCalled();
});
it('keeps file, preview and save failures visible and requires a fresh preview before retry',async()=>{
 await mount();
 mock.read.mockRejectedValueOnce(new Error('格式无法读取'));
 await upload([source()]);
 expect(disabledReason()).toContain('格式无法读取');
 await upload([source()]);
 mock.preview.mockRejectedValueOnce(new Error('无财务权限'));
 await change(field('登记人'),'甲人');
 expect(disabledReason()).toContain('无财务权限');
 expect(readSupportLog().events.at(-1)).toMatchObject({code:'preview_failed',cause:'permission'});
 await act(async()=>button('重新读取预览').click());
 mock.adopt.mockRejectedValueOnce(new Error('来源已变化'));
 await act(async()=>button('导入本月来源').click());
 expect(disabledReason()).toContain('来源已变化');
 expect(readSupportLog().events.at(-1)).toMatchObject({code:'save_failed',cause:'changed'});
 await act(async()=>button('重新读取预览').click());
 expect(button('导入本月来源').disabled).toBe(false);
 expect(mock.adopt).toHaveBeenCalledOnce();
});
it('explains an unmapped registrant and manual quantity errors without blocking a true zero',async()=>{
 await mount();await upload([source('MISSING',[['未知','订单号','数量'],['甲人','A',1]])]);
 expect(disabledReason()).toContain('未识别登记人列');
 await change(field('来源方式'),'manual');
 expect(disabledReason()).toContain('至少填写一家');
 await change(field('甲 代发件数'),'-1');
 expect(disabledReason()).toContain('非负整数');
 await change(field('甲 代发件数'),'0');
 expect(button('导入本月来源').disabled).toBe(false);
});
it('preselects only the ledger month and applies exactly the checked months to the saved rows',async()=>{
 const mixed={...source('DATES',[['日期','登记人','订单号','数量'],['2026/8/1','甲人','A',3],['9月1日','甲人','B',7],['2025-08-01','甲人','C',11],['日期不明','甲人','D',4]]),fileName:'代发.csv'};
 await mount();await upload([mixed]);await change(field('登记人'),'甲人');
 const month=label=>[...container.querySelectorAll('.dispatch-month-options label')].find(el=>el.textContent===label).querySelector('input');
 expect(month('2026-08（核算月）').checked).toBe(true);
 for(const label of ['2025-08','2026-09','未识别月份'])expect(month(label).checked).toBe(false);
 expect(mock.preview.mock.calls.at(-1)[0].rows.map(row=>row.businessId)).toEqual(['A']);
 await act(async()=>month('2026-09').click());expect(container.textContent).toContain('采用 10 件');
 await act(async()=>button('导入本月来源').click());
 expect(mock.adopt.mock.calls[0][0].rows.map(row=>row.sourcePeriod)).toEqual(['2026-08','2026-09']);
});
it('leaves unmatched months and undated sources unchecked without creating a zero batch',async()=>{
 await mount();await upload([{...source(),fileName:'代发.csv',sheetName:'7月'},{...source('UNKNOWN'),fileName:'代发.csv'}]);
 await change(field('登记人'),'甲人');
 expect(container.textContent).toContain('未找到 2026-08');expect(mock.preview).not.toHaveBeenCalled();
 expect(disabledReason()).toContain('所选月份没有代发记录');
 expect(button('导入本月来源').disabled).toBe(true);
});
it('defaults to no registrant, searches identified names and previews append/replacement totals without mutating prior sources',async()=>{
 const prior=Object.freeze({fileHash:'OLD',fileName:'old.xlsx',sheetName:'旧来源'});
 const state={...base,dispatch:{id:'OLD',sources:Object.freeze([prior]),adoptedQuantityExact:'10',revision:1,rowCount:1},adoptedRows:[{kind:'dispatch',fileHash:'OLD',sourceSheet:'旧来源',sourceRow:2,ownerMarker:'此前人员',quantityExact:'10'}]};
 await mount(state);await upload([source()]);expect(mock.preview).not.toHaveBeenCalled();expect(field('登记人').value).toBe('');
 expect(container.textContent).not.toContain('预览采用');expect(container.querySelector('.report-source input[type=checkbox]')).toBeNull();
 await change(field('搜索登记人'),'甲人');expect([...field('登记人').options].map(option=>option.text)).not.toContain('乙人');
 await change(field('登记人'),'甲人');expect(container.textContent).toContain('本次筛选新增 1 行 / 3 件；保留已有 1 行');expect(container.textContent).toContain('整月 10 → 13 件');
 await upload([source()]);expect(container.textContent).toContain('重复文件/工作表已跳过');expect(container.querySelectorAll('.report-source')).toHaveLength(1);
 await change(field('已有来源处理'),'replace');expect(container.textContent).toContain('整月 10 → 3 件');expect(container.textContent).toContain('全部已有来源将被本次内容替换');
 expect(state.dispatch.sources).toHaveLength(1);await act(async()=>button('导入并更新本月来源').click());expect(mock.adopt).toHaveBeenCalledTimes(1);expect(mock.adopt.mock.calls[0][0].rows).toHaveLength(1);
});
it('shows the chosen SHEIN columns, compares only matching rows and finds zero or blank orders before adoption', async()=>{
 const exported=source('RECEIPTS',[
   ['完成日期','登记人','店铺','订单号','SKC 数量（件）','数量总计','SHEIN 发货件数','SHEIN 入仓件数','SHEIN 入库时间'],
   ['8/1','甲人','示例SH42','ORDER-A',7,18,7,5,'8/2'],
   ['8/2','甲人','示例SH42','ORDER-ZERO',3,null,3,0,''],
   ['8/3','甲人','示例SH42','ORDER-EMPTY',8,null,8,'',''],
   ['8/4','甲人','示例SH43','ORDER-MORE',1,1,1,2,''],
   ['8/5','甲人','示例SH42','SAME',2,2,2,2,''],
   ['8/6','乙人','示例SH42','OTHER',100,100,100,1,''],
   ['9/6','甲人','示例SH42','OTHER-MONTH',200,200,200,1,'']]);
 await mount({...base,stores:['42']});
 await upload([exported]);
 const notice=()=>container.querySelector('.dispatch-receipt');
 expect(notice().textContent).toContain('数量取 H 列「SHEIN 入仓件数」，按 A 列「完成日期」筛选月份');
 await change(field('登记人'),'甲人');
 expect(notice().textContent).toContain('本次新增 4 行，入仓 9 件，含 1 行 0 件。1 行入仓空白');
 expect(notice().textContent).toContain('3 行有差异，入仓合计少 4 件');
 expect(notice().textContent).toContain('3 行入库时间为空');
 expect(notice().textContent).not.toMatch(/OTHER|SAME/);
 expect(container.textContent).toContain('代发金额 ¥6.30');
 expect(container.textContent).toContain('43（2 件）');
 const search=notice().querySelector('input[type=search]');
 await change(search,'empty');
 expect(notice().textContent).toContain('ORDER-EMPTY');
 expect(notice().textContent).not.toContain('ORDER-ZERO');
 await change(search,'3');
 expect(notice().textContent).toContain('ORDER-ZERO');
 expect(notice().textContent).not.toContain('ORDER-EMPTY');
 await change(field('数量'),'4');
 expect(notice().textContent).toContain('当前使用其他数量列');
 expect(notice().textContent).not.toContain('行有差异');
 expect(container.textContent).toContain('最终整月：采用 21 件');
 await change(field('数量'),'7');
 await act(async()=>button('导入本月来源').click());
 const saved=mock.adopt.mock.calls[0][0];
 expect(saved.rows.map(row=>row.quantityExact)).toEqual(['5','0','2','2']);
 expect(saved.sources[0].mapping.quantity).toBe('7');
 expect(saved.sources[0].ignored).toContainEqual(expect.objectContaining({businessId:'ORDER-EMPTY',reason:'missing_quantity'}));
 expect(JSON.stringify(readSupportLog().events)).not.toMatch(/ORDER-EMPTY|ORDER-ZERO|ORDER-A/);
});
it('keeps ambiguous receipt headers blocked until explicitly mapped and never falls back from blanks',async()=>{
 const sheet=source('AMBIG',[
  ['完成日期','登记人','店铺','订单号','SKC 数量（件）','SHEIN 入库件数','SHEIN 入仓件数'],
  ['8/2','甲人','甲','P1',40,'',2]]);
 await mount();
 await upload([sheet]);
 await change(field('登记人'),'甲人');
 expect(disabledReason()).toContain('未识别数量列');
 expect(container.textContent).toContain('多个 SHEIN 入仓件数列');
 await change(field('数量'),'5');
 expect(disabledReason()).toContain('没有有效记录');
 expect(container.textContent).toContain('入仓空白，已跳过');
 expect(mock.preview).not.toHaveBeenCalled();
 await change(field('数量'),'6');
 expect(container.textContent).toContain('最终整月：采用 2 件');
 expect(button('导入本月来源').disabled).toBe(false);
});
it('enriches adopted rows from the same immutable file without adding the quantities again', async () => {
 const csv=source('SAME',[['日期','登记人','店铺','SKC','订单号','数量'],['8月6日','甲人','甲','STYLE','A',3]]);
 const prior={kind:'dispatch',fileHash:'SAME',sourceSheet:'CSV',sourceRow:2,ownerMarker:'甲人',platformSkc:'STYLE',businessId:'A',store:'甲',quantityExact:'3'};
 await mount({...base,dispatch:{id:'PREVIOUS',kind:'dispatch',mode:'files',adoptedQuantityExact:'3',sources:[]},adoptedRows:[prior]});
 await upload([csv]);await change(field('登记人'),'甲人');
 expect(container.textContent).toContain('已从原表补全 1 行登记日期');
 await act(async()=>button('导入并更新本月来源').click());
 expect(mock.adopt.mock.calls[0][0].rows).toEqual([{...prior,dispatchDate:'2026-08-06',dispatchDateSourceRow:2}]);
 expect(prior.dispatchDate).toBeUndefined();
});
it('keeps an explicit old manual aggregate when adding file records',async()=>{
 await mount({...base,dispatch:{mode:'manual',adoptedQuantityExact:'10',revision:1,rowCount:0,sources:[]}});await upload([source()]);await change(field('登记人'),'甲人');
 expect(container.textContent).toContain('整月 10 → 13 件');
});
it('ignores out-of-order preview responses and can only adopt the latest registrant selection',async()=>{
 await mount();const pending=[];mock.preview.mockImplementation(input=>new Promise(resolve=>pending.push({input,resolve})));
 await upload([source()]);await change(field('登记人'),'甲人');expect(button('导入本月来源').disabled).toBe(true);
 expect(disabledReason()).toContain('正在更新代发预览');
 await change(field('登记人'),'乙人');expect(pending).toHaveLength(2);
 await act(async()=>pending[1].resolve(check(pending[1].input)));expect(container.textContent).toContain('采用 7 件');
 await act(async()=>pending[0].resolve(check(pending[0].input)));expect(container.textContent).toContain('采用 7 件');
 await act(async()=>button('导入本月来源').click());expect(mock.adopt.mock.calls[0][0].rows.map(row=>row.ownerMarker)).toEqual(['乙人']);
});
it('shows empty skipped selections and mapping failures without making a zero-value import',async()=>{
 await mount();await upload([source('EMPTY',[['登记人','店铺','订单号','数量'],['甲人','甲','EMPTY',' ']])]);await change(field('登记人'),'甲人');
 expect(container.textContent).toContain('已跳过 1 条无数量记录');expect(container.textContent).toContain('没有有效记录');expect(mock.preview).not.toHaveBeenCalled();expect(button('导入本月来源').disabled).toBe(true);
 await upload([source('BROKEN',[['姓名','订单号','未知'],['乙人','BROKEN',2]])]);expect(container.textContent).toContain('未识别数量列');
});
it('resolves only real cross-file conflicts in place and refreshes automatically after keeping or excluding rows',async()=>{
 await mount();await upload([source('ONE'),source('TWO')]);await change(field('登记人'),'甲人');
 expect(container.textContent).toContain('跨文件相似记录');expect(button('导入本月来源').disabled).toBe(true);
 expect(disabledReason()).toContain('1 条跨文件相似记录');
 await act(async()=>button('核对相似记录').click());
 expect(document.activeElement.textContent).toContain('跨文件相似记录');
 await act(async()=>button('保留全部记录').click());expect(button('导入本月来源').disabled).toBe(false);expect(mock.preview.mock.calls.at(-1)[0].reviewedCrossFileConflicts).toBe(true);
 await act(async()=>button('排除此条').click());expect(container.textContent).not.toContain('跨文件相似记录');expect(container.textContent).toContain('采用 3 件');expect(mock.preview.mock.calls.at(-1)[0].sources[1].excludedRows).toMatchObject([{sourceRow:2,businessId:'A'}]);
});
it('automatically selects every search match with signed amounts and real zero without a second selector',async()=>{
 await mount(base,'deduction');await upload([source('DEDUCTION',[['供方货号','店铺','订单号','分摊金额'],['CODE-X','甲','ORDER','-0.899'],['CODE-Y','甲','ORDER','0']])]);
 expect(mock.preview).not.toHaveBeenCalled();await change(field('搜索货号'),'CODE');
 expect(supplier('CODE-X').checked).toBe(true);expect(supplier('CODE-Y').checked).toBe(true);
 expect(container.textContent).toContain('有符号扣款合计 -0.90 元');expect(mock.preview.mock.calls.at(-1)[0].rows).toHaveLength(2);
 expect([...container.querySelectorAll('.report-preview-rows td[title]')].map(cell=>[cell.textContent,cell.title])).toEqual([['-0.90','-0.899'],['0.00','0']]);
 expect(mock.preview.mock.calls.at(-1)[0].sources[0].selection).toMatchObject({supplierNumbers:['CODE-X','CODE-Y'],matchMode:'exact'});
});
it('keeps explicit selections when clearing search and ignores unrelated sheets with missing amounts',async()=>{
 await mount(base,'deduction');
 await upload([source('D',[['供方货号','店铺','订单号','扣款金额'],['CODE-X','甲','X','2.009'],['CODE-Y','甲','Y','-1']]),source('UNRELATED',[['货号','未知金额'],['OTHER',9]])]);
 expect(mock.preview).not.toHaveBeenCalled();await change(field('搜索货号'),'X');
 expect(supplier('CODE-X').checked).toBe(true);expect(supplier('CODE-Y')).toBeUndefined();expect(container.textContent).toContain('有符号扣款合计 2.01 元');
 await change(field('搜索货号'),'');expect(supplier('CODE-X').checked).toBe(true);expect(supplier('CODE-Y').checked).toBe(false);expect(container.textContent).toContain('有符号扣款合计 2.01 元');
 await act(async()=>button('导入本月来源').click());expect(mock.adopt.mock.calls[0][0].rows).toMatchObject([{supplierNumber:'CODE-X',signedAmountExact:'2.009',sourceRow:2}]);
});
it('rounds each displayed amount and the exact total independently while adopting the original amounts', async()=>{
 await mount(base,'deduction');
 await upload([source('ROUND',[['供方货号','店铺','订单号','扣款金额'],['A','甲','O1','0.004'],['A','甲','O2','0.004'],['A','甲','O3','-0.415']])]);
 await act(async()=>button('采用全部货号').click());
 expect([...container.querySelectorAll('.report-preview-rows td[title]')].map(cell=>cell.textContent)).toEqual(['0.00','0.00','-0.42']);
 expect(container.textContent).toContain('有符号扣款合计 -0.41 元');
 await act(async()=>button('导入本月来源').click());
 expect(mock.adopt.mock.calls[0][0].rows.map(row=>row.signedAmountExact)).toEqual(['0.004','0.004','-0.415']);
});
it('supports cross-sheet multiple codes, individual deselection, all search results and empty results without double counting',async()=>{
 await mount(base,'deduction');
 const first=source('F',[['货号','店铺','扣款单号','扣款金额'],['YW-sh27-FFFV','甲','A','-1.001'],['YW-SH27-FFFV','甲','B','2.002'],['OTHER','甲','C','8']]);
 const second={...source('F',[['货号','店铺','扣款单号','扣款金额'],['YW-20-FFFV','甲','D','0.0009']]),sheetName:'另一页'};
 await upload([first,second]);await change(field('搜索货号'),' ＦＦＦＶ ');
 expect(mock.preview.mock.calls.at(-1)[0].rows).toHaveLength(3);expect(container.textContent).toContain('有符号扣款合计 1.00 元');
 await toggle('YW-SH27-FFFV',false);expect(container.textContent).toContain('有符号扣款合计 -1.00 元');expect(mock.preview.mock.calls.at(-1)[0].rows).toHaveLength(2);
 await act(async()=>button('全选搜索结果').click());expect(container.textContent).toContain('有符号扣款合计 1.00 元');
 await upload([first,second]);expect(container.textContent).toContain('重复文件/工作表已跳过');expect(mock.preview.mock.calls.at(-1)[0].rows).toHaveLength(3);
 await change(field('搜索货号'),'not-found');expect(container.textContent).toContain('没有匹配货号');expect(button('导入本月来源').disabled).toBe(true);
 await change(field('搜索货号'),'');expect(button('导入本月来源').disabled).toBe(true);
 await act(async()=>button('采用全部货号').click());expect(mock.preview.mock.calls.at(-1)[0].rows).toHaveLength(4);expect(container.textContent).toContain('有符号扣款合计 9.00 元');
 await toggle('OTHER',false);expect(container.textContent).toContain('有符号扣款合计 1.00 元');
 await act(async()=>button('清空选择').click());expect(button('导入本月来源').disabled).toBe(true);
});
it('automatically selects newly loaded search matches while preserving individual exclusions',async()=>{
 await mount(base,'deduction');await upload([source('F',[['货号','店铺','扣款单号','扣款金额'],['FFFV-A','甲','A',1],['FFFV-B','甲','B',2]])]);
 await change(field('搜索货号'),'FFFV');await toggle('FFFV-A',false);
 await upload([source('G',[['货号','店铺','扣款单号','扣款金额'],['FFFV-A','甲','C',4],['FFFV-C','甲','D',8],['OTHER','甲','E',16]])]);
 expect(supplier('FFFV-A').checked).toBe(false);expect(supplier('FFFV-C').checked).toBe(true);expect(container.textContent).toContain('有符号扣款合计 10.00 元');
});
it('invalidates a stale multiple-code preview before adoption',async()=>{
 await mount(base,'deduction');const pending=[];mock.preview.mockImplementation(input=>new Promise(resolve=>pending.push({input,resolve})));
 await upload([source('F',[['货号','店铺','扣款单号','扣款金额'],['FFFV-A','甲','A',1],['FFFV-B','甲','B',2]])]);
 await change(field('搜索货号'),'FFFV');await toggle('FFFV-A',false);expect(button('导入本月来源').disabled).toBe(true);
 await act(async()=>pending[1].resolve(check(pending[1].input)));await act(async()=>pending[0].resolve(check(pending[0].input)));
 expect(container.textContent).toContain('有符号扣款合计 2.00 元');await act(async()=>button('导入本月来源').click());
 expect(mock.adopt.mock.calls[0][0].rows.map(row=>row.supplierNumber)).toEqual(['FFFV-B']);
});
it('shows the dispatch amount for manual, file and real zero quantities before adoption',async()=>{
 await mount();await change(field('来源方式'),'manual');await change(field('甲 代发件数'),'100');
 expect(container.textContent).toContain('代发金额 ¥70.00');expect(container.textContent).toContain('采用后立即计入整月利润汇总');
 await change(field('甲 代发件数'),'0');expect(container.textContent).toContain('代发金额 ¥0.00');expect(button('导入本月来源').disabled).toBe(false);
 await change(field('甲 代发件数'),'');expect(container.querySelector('.report-dispatch-amount')).toBeNull();expect(button('导入本月来源').disabled).toBe(true);
 await change(field('来源方式'),'files');await upload([source()]);await change(field('登记人'),'甲人');expect(container.textContent).toContain('代发金额 ¥2.10');
});
it('automatically maps SH sheets, filters source cards and preserves source indexes when editing a visible mapping',async()=>{
 const state={...base,stores:['20店','27店']};await mount(state,'deduction');
 await upload([source('OTHER',[['货号','扣款金额'],['OTHER',9]]),{...source('F',[['货号','补扣款单号','扣款金额'],['FFFV-A','A','-0.0009']]),sheetName:'sh20'},{...source('F',[['货号','补扣款单号','扣款金额'],['FFFV-B','B','2']]),sheetName:'SH27'}]);
 await change(field('搜索货号'),'FFFV');expect(container.querySelectorAll('.report-source')).toHaveLength(2);expect(container.textContent).toContain('涉及 2 / 3 个工作表');
 const shop20=container.querySelector('[aria-label="sh20 实际店铺"]');expect(shop20.value).toBe('20店');expect(container.querySelector('[aria-label="SH27 实际店铺"]').value).toBe('27店');
 expect(container.textContent).toContain('有符号扣款合计 2.00 元');expect(mock.preview.mock.calls.at(-1)[0].rows.map(row=>row.store)).toEqual(['20店','27店']);
 expect(container.querySelector('td[title="-0.0009"]').textContent).toBe('0.00');
 await change(shop20,'27店');expect(mock.preview.mock.calls.at(-1)[0].rows.map(row=>row.store)).toEqual(['27店','27店']);
 const showAll=field('显示未涉及的工作表')??container.querySelector('.report-source-scope input');await act(async()=>Simulate.change(showAll,{target:{checked:true}}));
 expect(container.querySelectorAll('.report-source')).toHaveLength(3);expect(container.querySelector('[aria-label="sh20 实际店铺"]').value).toBe('27店');
 await act(async()=>button('导入本月来源').click());expect(mock.adopt.mock.calls[0][0].rows[0]).toMatchObject({originalStore:'sh20',store:'27店',storeMapping:{input:'sh20',target:'27店'}});
});
it('shows all unresolved selected sheets near the picker, locates their controls and prevents partial adoption until mapped',async()=>{
 const state={...base,stores:['20','20店','27店']};await mount(state,'deduction');
 const sheet=(name,rows)=>({...source(name,[['货号','扣款单号','扣款金额'],...rows]),sheetName:name});
 await upload([sheet('sh20',[['FFFV-A','A',1],['FFFV-A','B',2]]),sheet('missing',[['FFFV-B','C',3]]),sheet('SH27',[['FFFV-C','D','-0.0009']])]);
 await change(field('搜索货号'),'FFFV');expect(mock.preview).not.toHaveBeenCalled();expect(container.textContent).toContain('2 个涉及工作表、3 条选中记录缺少实际店铺');expect(button('导入本月来源').disabled).toBe(true);
 await act(async()=>button('定位 sh20（2 条）').click());expect(document.activeElement).toBe(container.querySelector('[aria-label="sh20 实际店铺"]'));
 await change(container.querySelector('[aria-label="sh20 实际店铺"]'),'20店');expect(mock.preview).not.toHaveBeenCalled();
 await change(container.querySelector('[aria-label="missing 实际店铺"]'),'27店');expect(container.textContent).toContain('有符号扣款合计 6.00 元');expect(button('导入本月来源').disabled).toBe(false);
 await change(container.querySelector('[aria-label="sh20 实际店铺"]'),'');expect(button('导入本月来源').disabled).toBe(true);expect(container.textContent).toContain('1 个涉及工作表、2 条选中记录缺少实际店铺');
});
it('does not ask again about previously reviewed conflicts when adding unrelated records',async()=>{
 const row={kind:'dispatch',fileHash:'OLD-A',sourceName:'old-a.csv',sourceSheet:'CSV',sourceRow:2,store:'甲',businessId:'OLD-ORDER',quantityExact:'2'};
 await mount({...base,dispatch:{adoptedQuantityExact:'4',rowCount:2,revision:1,sources:[],reviewedCrossFileConflicts:true},adoptedRows:[row,{...row,fileHash:'OLD-B',sourceName:'old-b.csv'}]});
 await upload([source()]);await change(field('登记人'),'甲人');expect(container.textContent).not.toContain('跨文件相似记录');expect(button('导入并更新本月来源').disabled).toBe(false);
});

it('shows unassigned XLSX source rows outside adopted quantities and explains counted text numbers without another confirmation',async()=>{
 await mount();const s={...source('XLSX',[['登记人','店铺','SKC','订单号','数量'],['甲人','甲','A','O1',100],['','','B','O2','23'],['','','C','O3',28]]),fileName:'2026年8月代发.xlsx',sheetName:'月度',sourceFormat:'xlsx',merges:[{s:{r:1,c:0},e:{r:2,c:0}}]};
 await upload([s]);await change(field('登记人'),'甲人');
 expect(container.textContent).toContain('1 条登记人不明记录');expect(container.textContent).toContain('共 23 件，已计入预览');
 expect(container.textContent).toContain('采用 123 件');expect(container.textContent).toContain('O3');
 expect(button('导入本月来源').disabled).toBe(false);await act(async()=>button('导入本月来源').click());
 const adopted=mock.adopt.mock.calls[0][0];expect(adopted.rows).toHaveLength(2);expect(adopted.sources[0].ignored).toContainEqual(expect.objectContaining({reason:'unassigned_owner',quantityExact:'28',sourceRow:4}));
});

it('keeps historical adopted counts intact and allows replacing the current source directly',async()=>{
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;container=document.createElement('div');document.body.append(container);root=createRoot(container);
 const rows=Object.freeze([{kind:'dispatch',sourceFormat:'xlsx',fileHash:'OLD',sourceName:'old.xlsx',sourceSheet:'来源',sourceRow:4,inheritedFrom:3,quantityExact:'28'}]);
 await act(async()=>root.render(<AdoptedDispatchNotice rows={rows} locked/>));
 expect(container.textContent).toContain('共 28 件');expect(container.textContent).toContain('历史采用值保持不变');expect(container.textContent).toContain('替换已有来源');expect(rows[0].quantityExact).toBe('28');
});

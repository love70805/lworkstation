import { useState } from 'react';
import { utils as sheetUtils } from 'xlsx';
import { dispatchReceiptLayout, supplementHeaders, supplementRowLabel } from '../domain/monthlySupplements';
import { includesSearch } from '../lib/textSearch';
import { Button } from './UI';

function ReceiptIssues({ issues }) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(50);
  const matches = query.trim() ? issues.filter(({row}) =>
    includesSearch(row.businessId, query) || includesSearch(row.sourceRow, query)) : issues;
  return <details>
    <summary>查看数量差异和空白行（{issues.length}）</summary>
    <label>查找原表记录 <input type="search" value={query} placeholder="订单号或原表行号"
      onChange={event=>{setQuery(event.target.value);setLimit(50);}} /></label>
    <div className="dispatch-receipt-rows">
      {!matches.length && <p>未找到匹配的差异或空白行。</p>}
      {matches.slice(0,limit).map(({row,skc})=><p key={row.sourceRow}>
        {supplementRowLabel(row)} · {skc !== null && `SKC ${skc} 件 · `}
        <strong>{row.reason === 'missing_quantity' ? '入仓空白，已跳过' : `入仓 ${row.quantityExact} 件`}</strong>
      </p>)}
      {matches.length > limit && <Button onClick={()=>setLimit(limit+50)}>查看更多记录</Button>}
    </div>
  </details>;
}

export default function DispatchReceiptNotice({source, review}) {
  const headers = supplementHeaders(source,source.headerRow);
  const layout = dispatchReceiptLayout(headers);
  if (!layout) return null;
  const quantity = Number(source.mapping.quantity), date = Number(source.mapping.date);
  const column = index => `${sheetUtils.encode_col(index)} 列「${String(headers[index]).trim()}」`;
  const receiptSelected = layout.receipts.includes(quantity);
  const problem = !layout.receipts.length ? '有 SHEIN 物流件数，未找到入仓件数。'
    : layout.receipts.length > 1 ? '找到多个 SHEIN 入仓件数列。' : '';
  return <section className="report-source-notice dispatch-receipt" aria-label="SHEIN 入仓核对">
    {quantity >= 0 && <p><strong>数量取 {column(quantity)}</strong>
      {date >= 0 ? `，按 ${column(date)}筛选月份。` : '，未选择日期列。'}
      {String(headers[date]).trim()==='完成日期' && !review?.blankDates && '跨月入仓请另核入库时间。'}</p>}
    {!receiptSelected && <p role="alert">{problem}{quantity < 0 ? '请核对原表或在高级设置中选择数量列。'
      : '当前使用其他数量列，请核对后再导入。'}</p>}
    {receiptSelected && !review && <p>入仓为 0 的记录保留，空白行跳过。</p>}
    {review && <p>本次新增 {review.count} 行，入仓 {review.quantity} 件，含 {review.zero} 行 0 件。{review.missing > 0 && `${review.missing} 行入仓空白，已跳过。`}</p>}
    {review?.blankDates > 0 && <p>新增记录中有 {review.blankDates} 行入库时间为空，无法据此确认入库月份。</p>}
    {review?.changed > 0 && <p>对比 {review.comparable} 行有记录的 SKC 数量，{review.changed} 行有差异，{review.delta === '0' ? '合计相同' :
      `入仓合计${review.delta.startsWith('-') ? '少' : '多'} ${review.delta.replace(/^-/, '')} 件`}。</p>}
    {review?.issues.length > 0 && <ReceiptIssues issues={review.issues}/>}
  </section>;
}

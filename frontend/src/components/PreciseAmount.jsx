import { useState } from 'react';
import { createPortal } from 'react-dom';
import { needsCostRatio, Exact, amountText, displayMoneyToCents, groupAmountText } from '../domain/profitAmounts';
import { Modal } from './UI';
import '../styles/preciseAmount.css';

function AmountDetails({ label, value, fraction, close }) {
  const repeating = needsCostRatio(value, fraction);
  const exact = repeating ? amountText(value) + '…' : new Exact(value).toFixed();
  return createPortal(
    <div onClick={event => event.stopPropagation()}>
      <Modal open size="small" className="amount-details" title={label + '原值'} onClose={close}>
        <strong className="mono">{repeating ? '≈ ' : ''}¥{exact}</strong>
        {repeating && <p className="mono">{fraction.join(' ÷ ')}</p>}
        <p>{repeating ? '按上面的分数核算。' : ''}表内显示两位小数，计算使用原值。</p>
      </Modal>
    </div>, document.body);
}

export default function PreciseAmount({ value, fraction, label = '单件成本' }) {
  const [open, setOpen] = useState(false);
  if (value == null) return null;
  const shown = '¥' + groupAmountText(displayMoneyToCents(value));
  if (new Exact(value).decimalPlaces() <= 2) return shown;
  return <>
    <button type="button" className="precise-amount" aria-haspopup="dialog"
      aria-label={label + ' ' + shown + '，查看原值'} title={'查看' + label + '原值'}
      onClick={event => { event.stopPropagation(); setOpen(true); }}>{shown}</button>
    {open && <AmountDetails label={label} value={value} fraction={fraction} close={() => setOpen(false)} />}
  </>;
}

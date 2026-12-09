import { Button, Dialog, DialogTrigger, Popover } from 'react-aria-components';
import { ChevronDown, ExternalLink } from 'lucide-react';

function supplierUrls(supplier) {
  return [...new Set([supplier.sourceUrl, ...(supplier.sourceLinks ?? []).map(link => link.url)].filter(Boolean))];
}

function SupplierList({ suppliers, productName }) {
  return <Dialog aria-label={`${productName}的供应商与 1688 来源`}>
    <ul>
      {suppliers.map((supplier, index) => {
        const name = supplier.supplierName || supplier.supplierCode || '未填写供应商';
        const urls = supplierUrls(supplier);
        return <li className="product-supplier-line" key={supplier.supplierId || supplier.id || index}>
          <strong>{name}</strong>
          {urls.map((url, position) => <a key={url} href={url} target="_blank" rel="noreferrer"
            aria-label={`打开 ${name} 的 1688 来源${urls.length > 1 ? position + 1 : ''}`}>
            1688 来源{urls.length > 1 ? ` ${position + 1}` : ''}<ExternalLink size={13} />
          </a>)}
          {!urls.length && <small>待补链接</small>}
        </li>;
      })}
    </ul>
  </Dialog>;
}

export default function ProductSupplierCell({ product }) {
  const suppliers = product.supplierProfiles ?? product.offers ?? [];
  if (!suppliers.length) return <span className="pending-text">待补供应商</span>;
  const first = suppliers[0];
  const urls = supplierUrls(first);
  if (suppliers.length === 1 && urls.length <= 1) {
    const name = first.supplierName || first.supplierCode || (urls.length ? '1688 来源' : '待补供应商');
    return urls.length ? <a className="product-supplier-direct" href={urls[0]} target="_blank" rel="noreferrer"
      title={name} aria-label={`打开 ${name} 的 1688 来源`} onClick={event => event.stopPropagation()}>
      <span>{name}</span><ExternalLink size={13} />
    </a> : <span className="product-supplier-name" title={name}>{name}</span>;
  }
  const label = suppliers.length > 1 ? `${suppliers.length} 条来源` : `${urls.length} 个链接`;
  return <div onClick={event => event.stopPropagation()}>
    <DialogTrigger>
      <Button className="product-supplier-toggle" aria-label={`查看${product.name}的供应商，${label}`}>
        {label}<ChevronDown size={14} />
      </Button>
      <Popover className="board-select-popover product-supplier-popover" placement="bottom end" offset={4}>
        <SupplierList suppliers={suppliers} productName={product.name} />
      </Popover>
    </DialogTrigger>
  </div>;
}

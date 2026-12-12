// The table still sorts, selects and paginates products. A native row per SKU
// lets the tallest attribute, price or warehouse code size every related cell.
export default function ProductCatalogRows({ row, table, rowProps }) {
  const cells = row.getAllCells();
  const variants = row.original.displaySkuReferences;
  const fields = cells.filter(cell => cell.column.columnDef.meta?.renderSku);
  return <tbody className="product-record">
    <tr className="product-record-heading" {...rowProps}>
      {cells.map(cell => {
        const { id, columnDef } = cell.column;
        if (columnDef.meta?.renderSku) return null;
        if (id === 'name') return <td key={cell.id} className="product-record-name" colSpan={1 + fields.length}>
          <table.FlexRender cell={cell} />
        </td>;
        return <td key={cell.id} rowSpan={1 + variants.length} data-field={id}>
          <table.FlexRender cell={cell} />
        </td>;
      })}
    </tr>
    {variants.map(sku => <tr key={sku.id ?? sku.platformSku} className="product-sku-row" onClick={rowProps?.onClick}>
      <th scope="row"><span className="product-sku-branch">
        <strong className="mono">{sku.platformSku}</strong>
        <small title={sku.attribute}>{(sku.displayAttribute ?? sku.attribute) || '未填写属性'}</small>
      </span></th>
      {fields.map(({ column }) => <td key={column.id}>{column.columnDef.meta.renderSku(sku)}</td>)}
    </tr>)}
  </tbody>;
}

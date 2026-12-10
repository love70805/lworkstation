import { describe, expect, it } from "vitest";
import { erpProductTitle, suggestErpProductTitles } from "./erpProductTitles";

describe("bounded ERP Chinese title suggestions", () => {
  const specRow = (sku, name, spec, patch = {}) => ({ platformSku: sku, canonicalPlatformSku: sku, platformSkc: 'SKC',
    erpCatalogFields: { productName: { candidates: [{ value: name }] } },
    erpCatalogPurchases: [{ platformSku: sku, platformSkc: 'SKC', purchaseCatalog: { purchaseSpecificationAndModel1688: spec }, ...patch }] });
  it('converges variant labels only when the same SKU selling specification supports them', () => {
    expect(suggestErpProductTitles([specRow('A', '红色-收纳盒', '颜色:红色'), specRow('B', '蓝色-收纳盒', '颜色:蓝色')])).toMatchObject({ name: '收纳盒', needsChoice: false });
    expect(suggestErpProductTitles([specRow('A', '大号-3合1收纳架', '规格:大号'), specRow('B', '小号-3合1收纳架', '规格:小号')]).name).toBe('3合1收纳架');
    expect(suggestErpProductTitles([specRow('A', '2个装-收纳盒', '规格:2个装'), specRow('B', '4个装-收纳盒', '规格:4个装')]).name).toBe('收纳盒');
  });
  it('retains real differences and ignores missing, unrelated or mismatched purchase evidence', () => {
    for (const patch of [{ platformSku: 'OTHER' }, { platformSkc: 'OTHER' }, { purchaseCatalog: { specificationAndModel: '红色' } }]) {
      expect(suggestErpProductTitles([specRow('A', '红色-收纳盒', '颜色:红色', patch), specRow('B', '蓝色-收纳盒', '颜色:蓝色')]).needsChoice).toBe(true);
    }
    expect(suggestErpProductTitles([specRow('A', '红色-收纳盒', '颜色:红色'), specRow('B', '蓝色-沙滩帐篷', '颜色:蓝色')]).needsChoice).toBe(true);
    expect(suggestErpProductTitles([specRow('A', '型号 X200 黑色', '颜色:黑色')]).name).toBe('型号 X200 黑色');
  });
  it("converges observed color variants while preserving accessory as a separate choice", () => {
    const rows = ["1个蓝色星云收纳盒-FFV sh901", "1个黑色星云收纳盒-FFV sh901", "1pc备用挂绳扣sh672MNN"].map((value, index) => ({ platformSku: `S${index}`, canonicalPlatformSku: `S${index}`, erpCatalogFields: { productName: { candidates: [{ value }] } } }));
    expect(suggestErpProductTitles(rows.slice(0, 2))).toMatchObject({ name: "星云收纳盒", needsChoice: false });
    expect(suggestErpProductTitles(rows)).toMatchObject({ name: "", suggestedName: "星云收纳盒", needsChoice: true, candidates: [{ name: "星云收纳盒" }, { name: "备用挂绳扣" }] });
  });
  it("does not strip semantic model, quantity, color, or arbitrary personnel strings", () => {
    for (const name of ["蓝色妖姬 12件组合", "3合1收纳架", "2个装 挂绳扣", "型号 X200 黑色", "星云收纳盒-FFV", "ERP 合成商品"]) expect(erpProductTitle(name)).toBe(name);
  });
  it("normalizes compound colors and attached internal suffixes", () => {
    expect(erpProductTitle("1个灰粉色旅行收纳袋-KPXsh901")).toBe("旅行收纳袋");
    expect(erpProductTitle("1个黑灰色旅行收纳袋-KPXsh901")).toBe("旅行收纳袋");
  });
  it("recognizes a shared product subject across wood finishes, including repeated color labels", () => {
    const rows = [specRow("A", "胡桃木色票据夹", ""), specRow("B", "原色原木色票据夹", "")];
    const result = suggestErpProductTitles(rows);
    expect(result).toMatchObject({ name: "票据夹", needsChoice: false, candidates: [{
      rawNames: ["胡桃木色票据夹", "原色原木色票据夹"], platformSkus: ["A", "B"],
    }] });
    expect(suggestErpProductTitles([...rows].reverse()).name).toBe("票据夹");
    expect(suggestErpProductTitles([rows[0], specRow("B", "票据夹", "")]).name).toBe("票据夹");
    expect(suggestErpProductTitles([specRow("A", "黑色单杯款展示架1个", ""), specRow("B", "白色双杯款展示架1个", "")]).name).toBe("展示架");
  });
  it("recognizes a laundry bag across sibling sizes, without changing the source SKU titles", () => {
    const names = ["洗衣袋L码1个", "洗衣袋Ｍ码１个", "洗衣袋mini码1个", "洗衣袋XL码"];
    const siblings = names.map((name, i) => specRow("SKU-" + i, name, ""));
    const result = suggestErpProductTitles(siblings);
    expect(result).toMatchObject({ name: "洗衣袋", needsChoice: false });
    expect(result.candidates[0].rawNames).toEqual(names.map(name => name.normalize('NFKC')));
    expect(suggestErpProductTitles([siblings[0]]).name).toBe(names[0]);
    expect(suggestErpProductTitles([siblings[0], {...siblings[1], platformSku: siblings[0].platformSku}]).needsChoice).toBe(true);
    expect(suggestErpProductTitles([...siblings, specRow("OTHER", "洗衣袋拉链M码1个", "")]).needsChoice).toBe(true);
    expect(suggestErpProductTitles(["型号 X200 L码", "型号 X200 M码"].map((n,i) => specRow(String(i), n, ""))).needsChoice).toBe(true);
  });

  it("requires distinct sibling SKUs and keeps model names, accessories and structure differences", () => {
    const a = specRow("A", "胡桃木色票据夹", "");
    const b = specRow("B", "原色原木色票据夹", "");
    expect(suggestErpProductTitles([a]).name).toBe("胡桃木色票据夹");
    for (const other of [{ ...b, platformSku: "a" }, { ...b, platformSkc: "OTHER" }, { ...b, workspaceId: "OTHER" },
      specRow("B", "原木色壁挂票据夹", ""), specRow("B", "原木色票据夹底座", "")]) {
      expect(suggestErpProductTitles([a, other])).toMatchObject({ name: "", needsChoice: true });
    }
    expect(suggestErpProductTitles([a, b, specRow("C", "原木色票据夹底座", "")]).candidates.map(c => c.name)).toEqual(["票据夹", "原木色票据夹底座"]);
    expect(suggestErpProductTitles([specRow("A", "黑色3合1收纳架", ""), specRow("B", "白色3合1收纳架", "")]).name).toBe("3合1收纳架");
    expect(suggestErpProductTitles([specRow("A", "黑色夹具X200件", ""), specRow("B", "白色夹具X200件", "")]).name).toBe("夹具X200件");
  });
});

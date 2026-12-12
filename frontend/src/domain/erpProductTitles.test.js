import { titleFromOptionLabels } from "./catalogTitleVariants";
import { describe, expect, it } from "vitest";
import { erpProductTitle, suggestErpProductTitles } from "./erpProductTitles";

describe("optional use of SKU descriptions in a blank title", () => {
  it.each([
    [["蓝色折叠收纳盒"], "蓝色折叠收纳盒"],
    [["浅蓝色防水收纳包2pcs/1set", "粉色防水收纳包3pcs/1set"], "防水收纳包"],
    [["浅蓝色", "深蓝色"], ""], [["多色", "黑色"], ""], [["深灰色大号", "浅灰色小号"], ""],
    [["黑色车载支架", "黑色车载支架底座"], ""], [["浅灰色-白色"], ""], [["深绿色"], ""], [["灰黑色大号"], ""], [["黑色左手"], ""],
    [["A-多色-红色"], ""], [["随机混色套装"], ""], [[""], ""], [[], ""],
  ])("requires a specific name, preserving a unique descriptor %j", (values, title) => {
    expect(titleFromOptionLabels(values)).toBe(title);
  });
});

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

  it.each([
    ["玻璃量筒", ["玻璃量筒（30ml）2只","玻璃量筒[50ml]4只"], ["30ml","50ml"]],
    ["云杉风铃", ["云杉（朝雾）风铃","云杉【落霞】风铃"], ["图案:朝雾","图案:落霞"]],
    ["隔热茶垫", ["隔热茶垫【云岚】","隔热茶垫【山岫】"], ["云岚","山岫"]],
    ["折叠量勺", ["雾凇蓝折叠量勺20cm","樱茶粉折叠量勺25cm"], ["颜色:雾凇蓝","颜色:樱茶粉"]],
    ["防滑棋垫", ["1个黑色防滑棋垫","1个沙杏色防滑棋垫"], ["颜色:黑色(防滑) 尺寸:小号","颜色:沙杏色(防滑) 尺寸:大号"]],
    ["棉麻格纹书衣", ["棉麻格纹白书衣","棉麻格纹咖书衣"], ["颜色:棉麻格纹白","颜色:棉麻格纹咖"]],
    ["水彩礼袋", ["水彩海星礼袋2个","水彩海月礼袋3个"], ["多色-灰色海星","多色-紫色海月"]],
  ])("infers %s from sibling titles and their own independent option values", (name, titles, attributes) => {
    const rows = titles.map((title,i) => ({ ...specRow('ITEM-'+i,title,''), platformSkc:'unseen-family',attribute:attributes[i] }));
    const saved = structuredClone(rows);
    const result = suggestErpProductTitles(rows);
    expect(result).toMatchObject({name, needsChoice:false, candidates:[{rawNames:titles.map(t=>t.normalize('NFKC')),platformSkus:['ITEM-0','ITEM-1']}]});
    expect(suggestErpProductTitles([rows[1],rows[0],rows[1]]).name).toBe(name);
    expect(rows).toEqual(saved);
  });

  it("recognizes attested sibling sizes attached to a trailing single-piece label without trimming model codes", () => {
    const family = ["L", "M", "XL"].map(size=>({...specRow(size, "加厚挂衣袋"+size+"1个", ""),attribute:"多色-"+size}));
    expect(suggestErpProductTitles(family)).toMatchObject({name:"加厚挂衣袋",needsChoice:false});
    expect(suggestErpProductTitles([family[0]]).name).toBe("加厚挂衣袋L1个");
    expect(suggestErpProductTitles(family.map(row=>({...row,attributeConflict:true})))).toMatchObject({needsChoice:true});
    for (const model of ["型号滤筒","方形支架X","配件盒"]) {
      expect(suggestErpProductTitles(["L","M"].map(size=>({...specRow(size,model+size+"1个",""),attribute:size})))).toMatchObject({needsChoice:true});
    }
  });

  it("keeps a choice for competing subjects even when a majority of variants shares one title", () => {
    const rows = ['A','B','C','D'].map((sku,i) => ({...specRow(sku,i===3?'香料架底座':'香料架（'+(i+2)+'0cm）',''),attribute:i===3?'颜色:底座':'规格:长度'}));
    expect(suggestErpProductTitles(rows)).toMatchObject({name:'',suggestedName:'香料架',needsChoice:true,
      candidates:[{name:'香料架',platformSkus:['A','B','C']},{name:'香料架底座'}]});
    for(const pair of [['投影笔 X200','投影笔 X300'],['304调味罐','316调味罐'],['支架L型','支架M型'],
      ['滤筒','滤筒替换芯'],['指挥棒8档调节','指挥棒10档调节'],['折叠架2件组合','折叠架3件组合']]) {
      const variants=pair.map((title,i)=>({...specRow(String(i),title,''),attribute:i?'M':'L'}));
      expect(suggestErpProductTitles(variants)).toMatchObject({name:'',needsChoice:true});
    }
    expect(erpProductTitle('Brush123')).toBe('Brush123');
  });

  it("uses each independent SKU once and requires trusted options for unfamiliar labels", () => {
    const first = {...specRow('A','铅笔盒甲辰',''),attribute:'图案:甲辰'};
    const second = {...specRow('B','铅笔盒乙巳',''),attribute:'图案:乙巳'};
    expect(suggestErpProductTitles([first,second]).name).toBe('铅笔盒');
    for(const other of [{...second,platformSku:'a'}, {...second,attributeConflict:true}, {...second,workspaceId:'other'}, {...second,platformSkc:'OTHER'}]) {
      expect(suggestErpProductTitles([first,other]).needsChoice).toBe(true);
    }
    const conflicting={...first,erpCatalogFields:{productName:{candidates:[{value:'铅笔盒甲辰'},{value:'墨水瓶'}]}}};
    const unresolved=suggestErpProductTitles([first,conflicting,second]);
    expect(unresolved.name).toBe('');
    expect(unresolved.candidates.map(c=>c.name)).toContain('铅笔盒乙巳');
    const missing=specRow('X','M码1个','');
    expect(suggestErpProductTitles([missing,specRow('Y','未命名商品','')])).toMatchObject({name:'',candidates:[],needsChoice:false});
  });

  it("retains the precise subject when a supplier uses its colour field for the product name", () => {
    const siblings = ["M", "L", "XL"].map(size => ({
      ...specRow(size, "1个黑色" + size + "加厚款护腕", "颜色:加厚款护腕;尺寸:" + size),
      attribute: "多色-黑色" + size,
    }));
    expect(suggestErpProductTitles(siblings)).toMatchObject({ name: "加厚款护腕", needsChoice: false });
    expect(suggestErpProductTitles([siblings[0]]).name).toBe("M加厚款护腕");
    expect(suggestErpProductTitles([siblings[0], specRow("NEW", "护腕替换绳", "")]).needsChoice).toBe(true);
  });
  it("allows a bounded colour mix only with a matching sibling and retains set descriptors", () => {
    const mix = specRow("A", "2白色+2黑色+2浅灰色窗帘夹", "");
    expect(suggestErpProductTitles([mix]).name).toBe("2白色+2黑色+2浅灰色窗帘夹");
    expect(suggestErpProductTitles([mix, specRow("B", "1个黑色窗帘夹", "")]).name).toBe("窗帘夹");
    expect(suggestErpProductTitles([mix, specRow("B", "窗帘夹底座", "")]).needsChoice).toBe(true);
    const rows = [specRow("A", "灰白灰整套(1米)拖把", "颜色:灰白灰整套"), specRow("B", "1个灰色整套(1米)拖把", "颜色:灰色整套")];
    expect(suggestErpProductTitles(rows).name).toBe("整套(1米)拖把");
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

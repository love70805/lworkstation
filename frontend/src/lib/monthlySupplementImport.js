import * as XLSX from "xlsx";
import Papa from "papaparse";
import { sha256 } from "../domain/profitReports";
import { suggestSupplementMapping } from "../domain/monthlySupplements";

function headerRow(cells,sourceRows,kind){let best=0,score=-1;cells.slice(0,30).forEach((row,index)=>{const count=Object.values(suggestSupplementMapping(row,kind)).filter(value=>Number(value)>=0).length;if(count>score){score=count;best=index;}});return sourceRows?.[best]??best+1;}

export async function readSupplementWorkbook(file, kind) {
  const extension = file.name.split(".").pop().toLowerCase();
  if (!(kind === "dispatch" ? ["xlsx","csv"] : ["xlsx"]).includes(extension)) throw new Error(kind === "dispatch" ? "代发请选择 XLSX 或 CSV。" : "扣款请选择 XLSX。");
  const buffer = await file.arrayBuffer();
  const fileHash = await sha256(buffer);
  if (extension === "csv") {
    let text;
    try { text=new TextDecoder('utf-8',{fatal:true}).decode(buffer); }
    catch { throw new Error('CSV不是有效的UTF-8文件，请另存为CSV UTF-8后导入，避免姓名乱码。'); }
    const parsed = Papa.parse(text,{skipEmptyLines:false});
    if (parsed.errors.some(error=>error.type!=="Delimiter")) throw new Error("CSV格式无效。");
    const sourceRows = [];
    let cursor = 0, line = 1;
    Papa.parse(text,{step:({meta})=>{sourceRows.push(line);line+=(text.slice(cursor,meta.cursor).match(/\r\n|\n|\r/g)??[]).length;cursor=meta.cursor;}});
    return [{fileHash,fileName:file.name,sheetName:"CSV",sourceFormat:'csv',cells:parsed.data,sourceRows,recordRows:parsed.data.map((_,index)=>index+1),headerRow:headerRow(parsed.data,sourceRows,kind)}];
  }
  const workbook = XLSX.read(buffer,{type:"array",cellDates:false});
  return workbook.SheetNames.map(sheetName=>{
    const sheet=workbook.Sheets[sheetName];
    const range=sheet['!ref']?{s:{r:0,c:0},e:XLSX.utils.decode_range(sheet['!ref']).e}:undefined;
    const cells=XLSX.utils.sheet_to_json(sheet,{header:1,raw:true,defval:"",blankrows:true,range});
    const sourceRows=cells.map((_,index)=>index+1);
    return {fileHash,fileName:file.name,sheetName,sourceFormat:'xlsx',cells,sourceRows,recordRows:sourceRows,merges:sheet['!merges']??[],date1904:Boolean(workbook.Workbook?.WBProps?.date1904),headerRow:headerRow(cells,sourceRows,kind)};
  }).filter(source=>source.cells.slice(source.headerRow).some(row=>row.some(value=>String(value??'').trim()&&!/^无$/.test(String(value).trim()))));
}

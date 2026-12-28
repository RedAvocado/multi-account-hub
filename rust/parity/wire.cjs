'use strict';
const zlib=require('node:zlib'), fs=require('node:fs'), path=require('node:path');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
function frame(data,compress=false,masked=false,opcode=1,fin=true){
  const mask=[38,27,142,255],n=data.length;
  const ext=n<126?0:n<65536?2:8;
  const buf=Buffer.alloc(2+ext+(masked?4:0)+n);
  buf[0]=(fin?128:0)|(compress?64:0)|opcode;
  buf[1]=(masked?128:0)|(ext===8?127:ext===2?126:n);
  if(ext===8)buf.writeBigUInt64BE(BigInt(n),2);else if(ext===2)buf.writeUInt16BE(n,2);
  if(masked){buf.set(mask,2+ext);for(let i=0;i<n;i++)buf[6+ext+i]=data[i]^mask[i&3]}
  else buf.set(data,2+ext);
  return buf;
}
const deflate=(b,level=6)=>zlib.deflateRawSync(b,{level,finishFlush:zlib.constants.Z_SYNC_FLUSH}).subarray(0,-4);
const plain=v=>Buffer.from(JSON.stringify(v));
function go(input) {
 const exe=path.join(__dirname,'flate');
 const rows=execFileSync(exe,{input:input.map(x=>x.toString()).join('\n')+'\n',encoding:'utf8',maxBuffer:1<<24}).trim().split('\n').map(x=>Buffer.from(x,'base64'));
 assert.equal(rows.length,input.length);
 rows.forEach((b,i)=>assert(zlib.inflateRawSync(Buffer.concat([b,Buffer.from([0,0,255,255])]),{finishFlush:2}).equals(input[i])));
 return rows;
}
const data=Array.from({length:512},(_,i)=>{
 const value=[' the',' value',' =','🛠️',' action','\n',' \\',' normal',' example',' fragment.'][i%10];
 const type='response.output_text.delta';
 const body={sequence_number:i+2,item_id:'msg_synthetic_0357890123456789',output_index:0,content_index:0,delta:value,logprobs:[]};
 return plain({type,...body});
});
const head=plain({type:'response.created',response:{id:'resp_test',status:'in_progress'}});
const end=plain({type:'response.completed',response:{id:'resp_test',status:'completed',usage:{input_tokens:103,output_tokens:27}}});
const profiles={};
function reply(codec,count,pace=0) {
 if(codec==='mixed'||codec==='long'){
   const id=codec+'-'+count;
   if(!profiles[id]){
     const event=(type,extra={})=>plain({type,...extra});
     const output=codec==='long'?Array.from({length:740},(_,i)=>require('node:crypto').createHash('sha256').update('sample'+i).digest('hex')).join(''):'text';
     const raw=[head,event('response.in_progress'),event('response.output_item.added',{item:{id:'example',type:'message'}}),
       event('response.content_part.added'), ...data.slice(0,count),event('response.output_text.done',{text:output}),
       event('response.content_part.done'),event('response.output_item.done',{item:{text:output}}),
       plain({response:{status:'completed',output:[{text:output}],usage:{input_tokens:99,output_tokens:88}},type:'response.completed'})];
     const frames=go(raw).map(b=>frame(b,true));
     profiles[id]={frames,reply:Buffer.concat(frames),first:frames.slice(0,5).reduce((n,f)=>n+f.length,0),
       decoded:raw.reduce((n,b)=>n+b.length,0)};
   }
   return {...profiles[id],pace};
 }
 if(!profiles[codec]){
   const raw=[head,...data,end];
   const encoded=codec==='go'?go(raw):codec==='raw'?raw:raw.map(b=>deflate(b));
   profiles[codec]=encoded.map(b=>frame(b,codec!=='raw'));
 }
 const all=profiles[codec];
 const frames=[all[0],...all.slice(1,1+count),all.at(-1)];
 return {frames,reply:Buffer.concat(frames),first:frames[0].length+frames[1].length,pace,decoded:[head,...data.slice(0,count),end].reduce((n,x)=>x.length+n,0)};
}
module.exports={frame,deflate,plain,go,reply,data};

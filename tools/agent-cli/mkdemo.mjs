import fs from 'node:fs';import path from 'node:path';import sharp from 'sharp';
const dir='sample-photos',files=[];
for(const e of fs.readdirSync(dir,{recursive:true,withFileTypes:true}))
 if(e.isFile()&&/\.jpe?g$/i.test(e.name))files.push(path.resolve(e.parentPath,e.name));
files.sort();const refs=[];
for(const[i,f]of files.entries()){const m=await sharp(f).metadata();
 const xmp=m.xmp?.toString('utf8')||''; const rm=xmp.match(/Rating="(\d)"/);
 const ex=m.exif?.toString('latin1')||''; const dm=ex.match(/(20\d\d):(\d\d):(\d\d)/);
 refs.push({id:'photo-'+(i+1),filename:path.basename(f),relativePath:f,absolutePath:f,subfolder:'',width:m.orientation>=5?m.height:m.width,height:m.orientation>=5?m.width:m.height,captureDate:dm?`${dm[1]}-${dm[2]}-${dm[3]}`:'2026-01-01',dateSource:dm?'exif':'file',rating:rm?+rm[1]:0,format:'jpeg',colorSpace:'srgb',hasEmbeddedProfile:false,fileSize:fs.statSync(f).size,hash:'h'+i});}
const frames=refs.slice(0,6).map((r,i)=>({id:'frame-'+(i+1),x:0.04+(i%3)*0.32,y:0.05+Math.floor(i/3)*0.47,w:0.28,h:0.42,zIndex:i,cornerRadiusMm:2,aspectLock:'free',
 image:{photoId:r.id,panX:0,panY:0,zoom:1,rotation90:0,fineRotationDeg:0,coverLock:true,smartReason:'FallbackCentre'}}));
const doc={version:1,title:'Agent CLI demo',canvas:{id:'c1',name:'A4L',widthMm:297,heightMm:210,dpi:300,backgroundColor:'#ffffff',gutterMm:4,outerMarginMm:10,linkMargins:true},frames,layoutSeed:1};
const proj={version:1,title:'Agent CLI demo',savedAt:new Date().toISOString(),sourceFolders:[{path:path.resolve(dir),recursive:true}],document:doc,pages:[{id:'pg1',name:'Page 1',document:doc}],activePageId:'pg1',photoRefs:refs};
fs.writeFileSync('/tmp/demo.folio.json',JSON.stringify(proj,null,2));console.log(refs.length,'photos');

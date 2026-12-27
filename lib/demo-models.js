'use strict';
// Same feature and CNN implementation as the SOCIETY 044 shadow trainer.
const {AwsClient}=require('aws4fetch');
const {gunzipSync}=require('node:zlib');
const zeros=n=>Array(n).fill(0);
function check(ok,msg){ if(!ok) throw Error(msg) }
function sigmoid(v){return 1/(1+Math.exp(-Math.max(-25,Math.min(25,v))))}
function dot(a,b){let r=0;for(let i=0;i<a.length;i++)r+=a[i]*b[i];return r}
function idx(a,t){let l=0,r=a.length;while(l<r){let m=(l+r)>>>1;if(a[m]<t)l=m+1;else r=m}return l}
function local(z,i){
  let x=new Float64Array(30),last=z.p[i],s=0,n=0,up=0,hi=last,lo=last;
  for(let k=1;k<=30;k++){
    const j=idx(z.t,z.t[i]-2000*k+0.001)-1;
    check(j>=z.start[i]&&j<=i,"window");
    let p=z.p[j],v=last-p; hi=Math.max(hi,p);lo=Math.min(lo,p);
    x[30-k]=v;s+=v*v;last=p;n+=Math.sign(v);up+=v!==0?1:0
  }
  let scale=Math.max(1e-14,Math.sqrt(s/30)),a=[1],sum=0,a0=0;
  for(let k=1;k<=30;k++){
    let v=x[30-k]/=scale;sum+=v;
    if(k<=5)a0+=Math.abs(v);
    if(k===1||k===2||k===3||k===5||k===10||k===15||k===30)a.push(sum/Math.sqrt(k))
  }
  a.push(n/10,up/30,hi>lo?2*(z.p[i]-lo)/(hi-lo)-1:0,a0/5,
    Math.sin(z.t[i]*Math.PI/30000),Math.cos(z.t[i]*Math.PI/30000),
    x[29]-x[28],sum*x[29]/10);
  return {x,a}
}
function cnn(m,x,y=0,rate=0){
  let act=new Float64Array(156),z=m.v[30];
  for(let f=0;f<6;f++){
    for(let p=0;p<26;p++){
      let a=m.bias[f];
      for(let j=0;j<5;j++)a+=m.w[5*f+j]*x[p+j];
      let v=Math.tanh(a);
      act[f*26+p]=v;z+=v*m.v[5*f+Math.min(4,Math.floor(p/5))]/(p>=20?6:5)
    }
  }
  const prob=sigmoid(z);
  if(rate){
    let delta=rate*((1+y)/2-prob);
    m.v[30]+=delta;
    for(let f=0;f<6;f++)for(let block=0;block<5;block++){
      let k=5*f+block,v=m.v[k],g=0;
      for(let p=block*5;p<block*5+(block===4?6:5);p++){
        let a=act[26*f+p],e=delta*v*(1-a*a)/(block===4?6:5);
        g+=a/(block===4?6:5);m.bias[f]+=e;
        for(let j=0;j<5;j++)m.w[5*f+j]+=e*x[p+j]
      }
      m.v[k]=v*(1-rate*.015)+delta*g
    }
  }
  return prob
}
async function load(env=process.env){
 const origin=new URL(env.OTC_ENDPOINT),name=env.OTC_BUCKET;
 check(origin.protocol==='https:'&&origin.pathname==='/'&&!origin.username&&!origin.password&&/^[a-z0-9-]+$/.test(name),'bucket configuration');
 origin.hostname=name+'.'+origin.hostname;
 const aws=new AwsClient({accessKeyId:env.OTC_ACCESS_KEY_ID,secretAccessKey:env.OTC_SECRET_ACCESS_KEY,
    service:'s3',region:env.OTC_REGION,retries:1});
 const path='ml-shadow/v1/runs/1798372800000-d9555ebc-5727-4930-8c2e-a1cadc76f945.json.gz';
 const r=await aws.fetch(new URL(path,origin),{redirect:'error',signal:AbortSignal.timeout(15000)});
 check(r.ok,'weights unavailable');
 const state=JSON.parse(gunzipSync(Buffer.from(await r.arrayBuffer()),{maxOutputLength:32000000}));
 check(state.until===1798372800000&&state.until<Date.now()&&state.version===1,'weights invalid');
 return state.models
}
function predict(models,h,pair,tape){
 const row=local(tape,tape.t.length-1);
 let prob;
 if(h===30)prob=cnn(models[30],row.x);
 else if(h===60){
   const p=models[60].pair[pair];
   if(!p||p.n<50)return null;
   prob=sigmoid(dot(row.a,p.w))
 }
 if(!Number.isFinite(prob))return null;
 return prob>=.5?'call':'put'
}
module.exports={load,predict};

// Thresholds fixed on the first 17 hours, before the V2 run. These are
// distances from the classifier boundary, not calibrated win probabilities.
function filterV2(strategy,pair,c,p,m10){
 if(![c,p,m10].every(Number.isFinite)||p<0||p>1||c<0||c>1)return null;
 const up=p>=.5,score=Math.abs(p-.5);
 if(strategy==='select'&&(c>=.5)===up&&(up?m10>0:m10<0)&&score<.0555859470845137)
   return up?'call':'put';
 if(strategy==='reversal'&&pair==='AUD/CHF OTC'&&!up&&m10>0&&score>=.03602465482376793)
   return 'put';
 return null
}
function predictV2(models,strategy,pair,tape){
 const personal=models[60].pair[pair];
 if(!personal||personal.n<50)return null;
 const row=local(tape,tape.t.length-1);
 return filterV2(strategy,pair,cnn(models[30],row.x),sigmoid(dot(row.a,personal.w)),row.a[4])
}
module.exports.filterV2=filterV2;
module.exports.predictV2=predictV2;

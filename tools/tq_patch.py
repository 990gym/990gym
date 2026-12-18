#!/usr/bin/env python3
# 990crm '오늘' 탭·숫자 화면 빠르게 (같은 결과, 창고 왕복 줄이기)
# 사용: python3 tq_patch.py <crm-edge.js 입력> <출력> <shadow|live|off>
#  shadow: 화면엔 옛 결과, 뒤에서 새 방식도 돌려 결과 비교 로그 [tq]
#  live:   새 방식으로 화면 보냄
#  off:    옛 방식만 (새 함수는 들어 있지만 안 씀)
import re, sys, subprocess
src, dst, mode = sys.argv[1], sys.argv[2], sys.argv[3]
assert mode in ('shadow', 'live', 'off')
s = open(src, encoding='utf8').read()
assert '__TQ_MODE' not in s, 'already patched'

def fn(name):
    i = s.find('async function %s(' % name)
    assert i >= 0 and s.count('async function %s(' % name) == 1, name
    m = re.compile(r'\}(async function |function |var )').search(s, i + 20)
    return s[i:m.start() + 1]

def rep(t, a, b, n=1):
    assert t.count(a) == n, (a[:80], t.count(a))
    return t.replace(a, b)

ma, On, wr, vr = fn('ma'), fn('On'), fn('wr'), fn('vr')

# 1) W9: 첫 왕복에 9쪽(9000줄)까지 한꺼번에. 쪽 순서·멈추는 규칙은 W와 같음
W9 = ('async function W9(e){let t=[],r=await Promise.all([0,1,2,3,4,5,6,7,8].map(s=>e().range(s*1e3,s*1e3+999)));'
      'for(let{data:s,error:a}of r){if(a)throw a;if(t.push(...s),s.length<1e3)return t}'
      'for(let n=9e3;;n+=8e3){let r=await Promise.all([0,1,2,3,4,5,6,7].map(s=>e().range(n+s*1e3,n+s*1e3+999)));'
      'for(let{data:s,error:a}of r){if(a)throw a;if(t.push(...s),s.length<1e3)return t}}}')

# 2) vrF: 출석 묶기 (W9 사용)
vrF = rep(vr, 'async function vr(', 'async function vrF(')
vrF = rep(vrF, 'await W(', 'await W9(')

# 3) XtF: 전체 회원권 (W9, 따로 공유 칸)
xt_old = 'Xt=()=>Ke("passes_all",3e5,()=>W(()=>d.from("crm_passes").select("id,member_id,product_name,category,status,starts_on,ends_on,total_count,registered_on,price_paid").neq("status","무효")))'
assert s.count(xt_old) == 1
XtF = 'var XtF=()=>Ke("passes_all_f",3e5,()=>W9(()=>d.from("crm_passes").select("id,member_id,product_name,category,status,starts_on,ends_on,total_count,registered_on,price_paid").neq("status","무효")));'

# 4) OnF: 출석은 60일 전 0시부터만 (계산이 쓰는 범위 그대로), 큰 자료는 W9
OnF = rep(On, 'async function On(', 'async function OnF(')
OnF = rep(OnF, 'Xt(),vr(new Date(Date.now()-100*X).toISOString())',
      'XtF(),vrF(new Date(Date.parse(`${A(t,-60)}T00:00:00+09:00`)).toISOString())')

# 5) wrF: 큰 자료 2개 W9, 뒤쪽 차례 기다림 2개를 동시에
wrF = rep(wr, 'async function wr(', 'async function wrF(')
wrF = rep(wrF, 'W(()=>d.from("crm_passes").select("id,member_id,category,product_name,status,starts_on,ends_on,remaining_count,total_count,registered_on").gte("ends_on",',
               'W9(()=>d.from("crm_passes").select("id,member_id,category,product_name,status,starts_on,ends_on,remaining_count,total_count,registered_on").gte("ends_on",')
wrF = rep(wrF, 'W(()=>d.from("crm_attendance").select("member_id,checked_at").gte("checked_at",new Date(Date.parse(r)-28*X)',
               'W9(()=>d.from("crm_attendance").select("member_id,checked_at").gte("checked_at",new Date(Date.parse(r)-28*X)')
tail_old = ('let D=await vt(s,Object.fromEntries(c.map(y=>[y.id,y])),void 0,l),P=[...new Set(c.filter(y=>y.registered_on&&y.registered_on>=A(e,-14)&&y.registered_on<=e).map(y=>y.member_id))],I=[];'
            'for(let y=0;y<P.length;y+=150){let j=await d.from("crm_passes").select("member_id,product_name,category,ends_on,registered_on,status").in("member_id",P.slice(y,y+150)).neq("status","무효").limit(5e3);if(j.error)throw j.error;I.push(j.data)}')
tail_new = ('let P=[...new Set(c.filter(y=>y.registered_on&&y.registered_on>=A(e,-14)&&y.registered_on<=e).map(y=>y.member_id))],__ck=[];'
            'for(let y=0;y<P.length;y+=150)__ck.push(P.slice(y,y+150));'
            'let[D,I]=await Promise.all([vt(s,Object.fromEntries(c.map(y=>[y.id,y])),void 0,l),'
            'Promise.all(__ck.map(async ck=>{let j=await d.from("crm_passes").select("member_id,product_name,category,ends_on,registered_on,status").in("member_id",ck).neq("status","무효").limit(5e3);if(j.error)throw j.error;return j.data}))]);')
wrF = rep(wrF, tail_old, tail_new)
OtF = 'async function OtF(){return Ke("dashboard_f",2e4,wrF)}'

# 6) maF: 사진 목록을 처음 왕복에 같이 받기, 위 빠른 함수 사용
maF = rep(ma, 'async function ma(){let[[,e],[,t],n]=await Promise.all([Ot(),On(),Tr()]),',
          'async function maF(){let __ph=W(()=>d.from("crm_members").select("id,photo_path").not("photo_path","is",null));__ph.catch(()=>{});'
          'let[[,e],[,t],n]=await Promise.all([OtF(),OnF(),Tr()]),')
maF = rep(maF, 'let{data:u}=await d.from("crm_members").select("id,photo_path").in("id",i).not("photo_path","is",null);',
          'let __is=new Set(i),u=(await __ph).filter(m=>__is.has(m.id));')

# 7) 시험 모드 비교
SH = r'''var __TQ_MODE="%s";
function __tqC(v,srt){if(Array.isArray(v)){var a=v.map(function(x){return __tqC(x,srt)});if(srt)a.sort();return"["+a.join(",")+"]"}
if(v&&typeof v==="object")return"{"+Object.keys(v).filter(function(k){return k!=="now"}).sort().map(function(k){return JSON.stringify(k)+":"+(k==="photo_url"?"1":__tqC(v[k],srt))}).join(",")+"}";
return JSON.stringify(v===undefined?null:v)}
function __tqW(a,b,p){if(p.length>120)return p;if(Array.isArray(a)&&Array.isArray(b)){if(a.length!==b.length)return p+".len"+a.length+"/"+b.length;for(var i=0;i<a.length;i++)if(__tqC(a[i])!==__tqC(b[i]))return __tqW(a[i],b[i],p+"["+i+"]");return p}
if(a&&b&&typeof a==="object"&&typeof b==="object"){var ks=Object.keys(a).concat(Object.keys(b)).filter(function(k,i,x){return x.indexOf(k)===i&&k!=="now"});for(var j=0;j<ks.length;j++){var k=ks[j];if(k==="photo_url")continue;if(__tqC(a[k])!==__tqC(b[k]))return __tqW(a[k],b[k],p+"."+k)}return p}return p}
function __tqS(name,oldF,newF){return async function(){var args=arguments;if(__TQ_MODE==="live")return newF.apply(null,args);var t0=Date.now(),r=await oldF.apply(null,args),t1=Date.now();
if(__TQ_MODE==="shadow"){var p=(async function(){var t2=Date.now(),x=await newF.apply(null,args),t3=Date.now();var A1=__tqC(r),B1=__tqC(x);
if(A1===B1)console.log("[tq] same "+name+" old="+(t1-t0)+" new="+(t3-t2));
else console.log("[tq] DIFF "+name+(__tqC(r,1)===__tqC(x,1)?" order":" values")+" old="+(t1-t0)+" new="+(t3-t2)+" at "+__tqW(r,x,""))})().catch(function(e){console.log("[tq] err "+name+" "+String(e&&e.message||e).slice(0,120))});
try{EdgeRuntime.waitUntil(p)}catch(_){}}return r}}
''' % mode

new_code = SH + W9 + vrF + XtF + OnF + wrF + OtF + maF
anchor = 'var Di={'
assert s.count(anchor) == 1
s = s.replace(anchor, new_code + anchor)
s = rep(s, 'dashboard:Ot,', 'dashboard:__tqS("dashboard",Ot,OtF),')
s = rep(s, 'todayQueue:ma,', 'todayQueue:__tqS("todayQueue",ma,maF),')
open(dst, 'w', encoding='utf8').write(s)
r = subprocess.run(['node', '--check', dst], capture_output=True, text=True)
if r.returncode:
    print(r.stderr[:2000]); sys.exit(1)
print('ok', mode, len(s))

import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const root=dirname(fileURLToPath(import.meta.url)), host='127.0.0.1'
const port=Number(process.env.MCP_CONSOLE_PORT||8789)
const upstream=new URL(process.env.DSH_MCP_ORIGIN||'http://127.0.0.1:8790').origin
const mcpPath=process.env.DSH_MCP_PATH||'/mcp'
const callbacks=new Map(), limit=4*1024*1024
let oauthOrigin=new URL(process.env.DSH_OAUTH_ISSUER||upstream).origin, oauthResource=upstream+mcpPath
async function discoverOAuth(){try{const r=await fetch(upstream+'/.well-known/oauth-protected-resource'+mcpPath);if(r.ok){const m=await r.json();if(typeof m.resource==='string')oauthResource=m.resource;if(Array.isArray(m.authorization_servers)&&typeof m.authorization_servers[0]==='string')oauthOrigin=new URL(m.authorization_servers[0]).origin}}catch{}}
function send(res,status,type,body,extra={}){const b=Buffer.isBuffer(body)?body:Buffer.from(String(body));res.writeHead(status,{'content-type':type,'content-length':String(b.length),'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer',...extra});res.end(b)}
async function body(req,max=limit){const a=[];let n=0;for await(const c of req){n+=c.length;if(n>max)throw Error('Request body too large');a.push(c)}return Buffer.concat(a)}
createServer(async(req,res)=>{try{
 const u=new URL(req.url||'/', 'http://'+host+':'+port)
 if(req.method==='GET'&&u.pathname==='/')return send(res,200,'text/html; charset=utf-8',await readFile(resolve(root,'index.html')))
 if(req.method==='GET'&&u.pathname==='/api/health'){await discoverOAuth();return send(res,200,'application/json',JSON.stringify({ok:true,upstream,mcpUrl:upstream+mcpPath,oauthOrigin,resource:oauthResource,callback:'http://'+host+':'+port+'/oauth/callback'}))}
 if(req.method==='GET'&&u.pathname==='/oauth/callback'){const code=u.searchParams.get('code'),state=u.searchParams.get('state');if(!code||!state)return send(res,400,'text/plain','Missing OAuth code/state');callbacks.set(state,{code,state,issuer:u.searchParams.get('iss')});return send(res,200,'text/html; charset=utf-8','<!doctype html><meta charset="utf-8"><h2>OAuth 授权回调已收到</h2><p>可以关闭本窗口，返回调试台。</p>')}
 if(req.method==='GET'&&u.pathname==='/api/oauth/callback'){const v=callbacks.get(u.searchParams.get('state')||'');if(!v)return send(res,204,'application/json','');callbacks.delete(v.state);return send(res,200,'application/json',JSON.stringify(v))}
 if(u.pathname.startsWith('/api/proxy/')){const path=u.pathname.slice(10)+u.search;if(!path.startsWith('/oauth/')&&!path.startsWith('/.well-known/'))return send(res,404,'text/plain','Not allowed');const b=['GET','HEAD'].includes(req.method)?undefined:await body(req,65536);const r=await fetch(new URL(path,oauthOrigin),{method:req.method,headers:{'content-type':req.headers['content-type']||'application/octet-stream',accept:req.headers.accept||'*/*'},body:b,redirect:'manual'});return send(res,r.status,r.headers.get('content-type')||'application/octet-stream',Buffer.from(await r.arrayBuffer()))}
 if(req.method==='POST'&&u.pathname==='/api/mcp'){const b=await body(req);const h={'content-type':req.headers['content-type']||'application/json',accept:req.headers.accept||'application/json, text/event-stream'};for(const k of ['authorization','mcp-session-id','mcp-protocol-version','last-event-id'])if(req.headers[k])h[k]=req.headers[k];const r=await fetch(new URL(mcpPath,upstream),{method:'POST',headers:h,body:b});const extra={};for(const k of ['mcp-session-id','mcp-protocol-version','www-authenticate']){const v=r.headers.get(k);if(v)extra[k]=v}return send(res,r.status,r.headers.get('content-type')||'application/json',Buffer.from(await r.arrayBuffer()),extra)}
 return send(res,404,'text/plain','Not found')
 }catch(e){if(!res.headersSent)send(res,500,'application/json',JSON.stringify({error:String(e)}));else res.end()}}).listen(port,host,()=>{console.log('MCP Regression Console: http://'+host+':'+port);console.log('DSH MCP upstream: '+upstream);console.log('Loopback only; tokens remain in browser session.')})

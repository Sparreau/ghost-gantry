#version 300 es
precision highp float; out vec4 o; uniform vec2 R; uniform vec3 base, rim, eye; uniform float lines, lean, mood;
float smin(float a,float b,float k){float h=clamp(.5+.5*(b-a)/k,0.,1.);return mix(b,a,h)-k*h*(1.-h);}
float el(vec3 p,vec3 r){float k=length(p/r);return k*(k-1.)/length(p/(r*r));}
vec3 bend(vec3 p){float d=max(0.,.45-p.y);p.x+=lean*(.40*d*d+.07*sin(d*3.4));p.z-=.06*sin(d*3.+1.);return p;}
float map(vec3 q){vec3 p=bend(q);float d=max(0.,.35-p.y),a=atan(p.z,p.x);
 float r=.56+.10*d+.035*d*sin(a*3.+d*1.2)+.075*d*sin(a*6.+d*2.2+.6)*smoothstep(.2,1.4,d);
 float body=max(length(p.xz*vec2(1.,1.12))-r,p.y-.35);float hem=-1.16+.24*sin(a*5.+.8)+.07*sin(a*9.);body=max(body,hem-p.y);
 float head=el(p-vec3(0,.35,0),vec3(.56,.62,.5));float s=smin(body,head,.06);
 float arm=min(el(p-vec3(.58,-.30,.30),vec3(.24,.10,.12)),el(p-vec3(-.55,-.34,.30),vec3(.18,.10,.12)));s=smin(s,arm,.22);
 float inner=max(length(p.xz)-(r-.07),p.y-.1);s=max(s,-max(inner,p.y+.35));
 return s*.62;}
float eyes(vec3 q){vec3 p=bend(q)-vec3(.06,.40,.46);p.x=abs(p.x)-.0;vec3 e=p-vec3(.205,0,0);float s=-mood*.62;e.xy=mat2(cos(s),sin(s),-sin(s),cos(s))*e.xy;float d=el(e,vec3(.15,.155,.16));return max(d,(e.y-.045));}
float mouth(vec3 q){vec3 p=bend(q)-vec3(.08,.13,.5);p.y-=.10*p.x+.9*p.x*p.x;return el(p,vec3(.13,.030,.16));}
vec3 nrm(vec3 p){vec2 e=vec2(.0015,0);return normalize(vec3(map(p+e.xyy)-map(p-e.xyy),map(p+e.yxy)-map(p-e.yxy),map(p+e.yyx)-map(p-e.yyx)));}
vec4 shade(vec2 uv){vec3 ro=vec3(.0,-.02,4.6),rd=normalize(vec3(uv*.40,-1.));float yaw=-.38;mat2 m=mat2(cos(yaw),sin(yaw),-sin(yaw),cos(yaw));ro.xz=m*ro.xz;rd.xz=m*rd.xz;
 float t=3.;bool hit=false;for(int i=0;i<220;i++){float d=map(ro+rd*t);if(d<.0008){hit=true;break;}t+=d;if(t>7.)break;}if(!hit)return vec4(0);
 vec3 p=ro+rd*t,n=nrm(p);float ph=p.y*lines;n=normalize(n+vec3(0,.42*cos(ph*6.2832),0)*(1.-abs(n.y)*.7));
 vec3 L=normalize(vec3(.55,.75,.75)),B=normalize(vec3(-.9,.15,-.45));L.xz=m*L.xz;B.xz=m*B.xz;
 float df=max(0.,dot(n,L)),w=.5+.5*dot(n,L),fr=pow(1.-max(0.,dot(n,-rd)),2.4),sp=pow(max(0.,dot(reflect(rd,n),L)),38.);
 float ao=clamp(map(p+n*.12)/.075,0.,1.);float gr=.80+.20*smoothstep(-.5,.5,sin(ph*6.2832+1.5));
 vec3 c=base*(.16+.95*df*df+.30*w)*gr*mix(.45,1.,ao)+rim*(fr*1.05+.55*max(0.,dot(n,B)))+vec3(1)*sp*.35;
 if(p.z>-.4){float e=eyes(p);if(e<.03){float k=smoothstep(.03,-.012,e);vec3 g=mix(vec3(.01,.015,.03),eye*1.25,smoothstep(-.02,-.085,e));c=mix(c,g,k);}else c+=eye*.30*exp(-e*16.);float q=mouth(p);c=mix(c,vec3(.01,.015,.03),smoothstep(.02,-.01,q));}
 float d2=max(0.,.45-p.y);float al=mix(1.,.0,smoothstep(1.05,1.80,d2+.10*sin(p.x*9.+p.y*7.)));al=mix(al,1.,fr*.35*step(.02,al));
 c=c/(1.+.22*c);return vec4(pow(c,vec3(.4545))*al,al);}
void main(){vec4 s=vec4(0);for(int i=0;i<3;i++)for(int j=0;j<3;j++)s+=shade((2.*(gl_FragCoord.xy+vec2(i,j)/3.)-R)/R.y*.86+vec2(-.12,-.07));o=s/9.;}

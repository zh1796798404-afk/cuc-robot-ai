import {
  BrowserWindow,
  session,
  WebContentsView,
} from 'electron';
import crypto from 'node:crypto';
import type {
  ArticleResult,
  BrowserBounds,
  BrowserState,
  ChatImageAttachment,
  ColumnDef,
  PickedElementInfo,
  PluginDetailRule,
  PluginExtractRule,
  PluginPaginationRule,
  PluginPreAction,
  RegionDomContext,
  WebHarvesterPlugin,
} from '@shared/types';
import { isSameSiteUrl } from '@shared/pluginSchema';
import {
  normalizeDateTime,
  pickHigherPrecisionDate,
  selectBestPublishDate,
} from '@shared/dateNormalizer';
import { IPC_CHANNELS } from '@shared/ipc';
import type { PageInspectionSnapshot } from './aiClient';
import { applyRowFilters, formatLocalDateYMD } from './rowFilter';
import { applyStealthToSession } from './browserStealth';
import { fetchWithSystemProxy } from './systemProxy';

export { applyRowFilters, formatLocalDateYMD };

export const USER_PARTITION = 'persist:webharvester-user';
const REGION_CAPTURE_PREFIX = '__WH_REGION__:';
const REGION_CAPTURE_CANCEL_PREFIX = '__WH_REGION_CANCEL__:';

export type AiVeilStage = 'idle' | 'observe' | 'list' | 'detail' | 'human' | 'done';
export type AiVeilMode = 'ai' | 'plugin';

const AI_VEIL_HOST_ID = '__cuc_ai_veil_host__';

function buildAiVeilInjectScript(payload: {
  stage: AiVeilStage;
  label?: string;
  progress?: string;
  tempHidden: boolean;
  mode?: AiVeilMode;
}): string {
  const payloadJson = JSON.stringify(payload);
  return `((initPayload) => {
    try {
      const HOST_ID = ${JSON.stringify(AI_VEIL_HOST_ID)};
      const existingHost = document.getElementById(HOST_ID);
      const existingCtrl = window.__cucAiVeilCtrl;

      if (existingCtrl && typeof existingCtrl.update === 'function' && existingHost && existingHost.isConnected) {
        existingCtrl.update(initPayload);
        return true;
      }

      if (existingCtrl && typeof existingCtrl.teardown === 'function') {
        try { existingCtrl.teardown(); } catch {}
      } else if (existingHost) {
        try { existingHost.remove(); } catch {}
      }

      if (!initPayload || initPayload.stage === 'idle') {
        return true;
      }

      const mountRoot = document.documentElement || document.body;
      if (!mountRoot) return false;

      const host = document.createElement('div');
      host.id = HOST_ID;
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText =
        'position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;' +
        'pointer-events:none!important;z-index:2147483645!important;margin:0!important;padding:0!important;' +
        'border:0!important;background:transparent!important;overflow:hidden!important;' +
        'contain:layout style paint!important;';
      if (initPayload.tempHidden) {
        host.style.display = 'none';
      }

      const shadow = host.attachShadow({ mode: 'closed' });

      const styleEl = document.createElement('style');
      styleEl.textContent = [
        ':host{all:initial;position:fixed;inset:0;pointer-events:none;}',
        'canvas{position:fixed;inset:0;width:100%;height:100%;display:block;pointer-events:none;}',
        /* Ego-inspired Obsidian Frosted Glass Bottom HUD */
        '.cuc-cap{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);display:inline-flex;align-items:center;gap:10px;height:40px;padding:0 16px 0 13px;border-radius:999px;background:rgba(19,22,30,0.84);backdrop-filter:blur(22px) saturate(165%);-webkit-backdrop-filter:blur(22px) saturate(165%);border:0.5px solid rgba(255,255,255,0.14);box-shadow:0 14px 36px rgba(15,23,42,0.32),0 2px 8px rgba(0,0,0,0.22),inset 0 0.5px 0 rgba(255,255,255,0.12);color:#f8fafc;font-family:"PingFang SC",-apple-system,BlinkMacSystemFont,"SF Pro Text","Hiragino Sans GB","Microsoft YaHei",sans-serif;font-size:12.5px;font-weight:500;letter-spacing:-0.005em;line-height:1.15;pointer-events:none;white-space:nowrap;opacity:0;transition:opacity 0.34s ease,transform 0.38s cubic-bezier(0.22,1,0.36,1),border-color 0.3s ease;}',
        '.cuc-cap.visible{opacity:1;transform:translateX(-50%) translateY(0) scale(1);}',
        '.cuc-cap.hidden{opacity:0;transform:translateX(-50%) translateY(10px) scale(0.95);}',
        '.cuc-cap.human{border-color:rgba(251,191,36,0.34);}',
        '.cuc-cap.plugin{border-color:rgba(52,211,153,0.34);}',
        '.cuc-cap.done{border-color:rgba(52,211,153,0.34);}',
        '.cuc-spin{width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;color:#93b4ff;}',
        '.cuc-spin svg{width:16px;height:16px;display:block;animation:cucSpin 1.35s linear infinite;}',
        '.cuc-cap.human .cuc-spin{color:#fbbf24;}',
        '.cuc-cap.plugin .cuc-spin{color:#34d399;}',
        '.cuc-cap.done .cuc-spin{color:#34d399;}',
        '.cuc-cap.done .cuc-spin svg{animation:none;}',
        '@keyframes cucSpin{from{transform:rotate(0deg);}to{transform:rotate(360deg);}}',
        '.cuc-cap-text{display:flex;flex-direction:column;gap:1px;}',
        '.cuc-cap-title{font-size:12.5px;font-weight:500;color:#f8fafc;}',
        '.cuc-cap-sub{font-size:10.5px;font-weight:400;color:rgba(226,232,240,0.68);font-family:"SF Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;}',
        '.cuc-badge{margin-left:4px;padding:3px 8px;border-radius:999px;font-size:10.5px;font-weight:500;background:rgba(99,132,255,0.20);color:#c7d8ff;border:0.5px solid rgba(147,180,255,0.28);}',
        '.cuc-cap.human .cuc-badge{background:rgba(245,158,11,0.22);color:#fde68a;border-color:rgba(251,191,36,0.34);}',
        '.cuc-cap.plugin .cuc-badge{background:rgba(16,185,129,0.22);color:#a7f3d0;border-color:rgba(52,211,153,0.36);}',
        '.cuc-cap.done .cuc-badge{background:rgba(16,185,129,0.22);color:#a7f3d0;border-color:rgba(52,211,153,0.34);}',
        /* Ego-inspired Gliding AI Ghost Cursor + Crisp Frosted Status Pill */
        '.cuc-cursor{position:fixed;top:0;left:0;z-index:2;pointer-events:none;opacity:0;will-change:transform,opacity;transition:opacity 0.28s ease;}',
        '.cuc-cursor.visible{opacity:1;}',
        '.cuc-cursor-arrow{width:20px;height:20px;display:block;filter:drop-shadow(0 3px 6px rgba(15,23,42,0.32));transform:translate(-2px,-2px);}',
        '.cuc-cursor-tag{position:absolute;top:16px;left:15px;display:inline-flex;align-items:center;gap:5px;padding:5px 11px;border-radius:10px;background:rgba(255,255,255,0.95);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border:0.5px solid rgba(15,23,42,0.09);box-shadow:0 8px 24px rgba(37,99,235,0.16),0 2px 6px rgba(15,23,42,0.10);color:#18181b;font-family:"PingFang SC",-apple-system,BlinkMacSystemFont,"SF Pro Text","Microsoft YaHei",sans-serif;font-size:12px;font-weight:500;line-height:1.2;white-space:nowrap;max-width:200px;overflow:hidden;text-overflow:ellipsis;}',
        '.cuc-cursor-ripple{position:fixed;top:0;left:0;width:30px;height:30px;margin:-15px 0 0 -15px;border-radius:50%;border:2px solid rgba(99,132,255,0.85);background:rgba(129,156,255,0.16);pointer-events:none;opacity:0;transform:scale(0.35);}',
        '.cuc-cursor-ripple.plugin{border-color:rgba(52,211,153,0.85);background:rgba(16,185,129,0.18);}',
        '.cuc-cursor-ripple.pop{animation:cucRipple 0.62s cubic-bezier(0.16,1,0.3,1) forwards;}',
        '@keyframes cucRipple{0%{opacity:0.95;transform:scale(0.35);}100%{opacity:0;transform:scale(2.15);}}',
      ].join('');

      const canvas = document.createElement('canvas');

      // Bottom dark glass HUD capsule
      const capsule = document.createElement('div');
      capsule.className = 'cuc-cap hidden';
      const spinWrap = document.createElement('span');
      spinWrap.className = 'cuc-spin';
      const SPINNER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><line x1="12" y1="2.5" x2="12" y2="6.2" opacity="1"/><line x1="12" y1="17.8" x2="12" y2="21.5" opacity="0.3"/><line x1="5.3" y1="5.3" x2="7.9" y2="7.9" opacity="0.88"/><line x1="16.1" y1="16.1" x2="18.7" y2="18.7" opacity="0.22"/><line x1="2.5" y1="12" x2="6.2" y2="12" opacity="0.72"/><line x1="17.8" y1="12" x2="21.5" y2="12" opacity="0.18"/><line x1="5.3" y1="18.7" x2="7.9" y2="16.1" opacity="0.56"/><line x1="16.1" y1="7.9" x2="18.7" y2="5.3" opacity="0.42"/></svg>';
      const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
      spinWrap.innerHTML = SPINNER_SVG;

      const capText = document.createElement('div');
      capText.className = 'cuc-cap-text';
      const labelEl = document.createElement('span');
      labelEl.className = 'cuc-cap-title';
      const subEl = document.createElement('span');
      subEl.className = 'cuc-cap-sub';
      capText.appendChild(labelEl);
      capText.appendChild(subEl);

      const badgeEl = document.createElement('span');
      badgeEl.className = 'cuc-badge';

      capsule.appendChild(spinWrap);
      capsule.appendChild(capText);
      capsule.appendChild(badgeEl);

      // Gliding AI Ghost Cursor + Frosted Tag
      const cursorEl = document.createElement('div');
      cursorEl.className = 'cuc-cursor';
      const arrowWrap = document.createElement('span');
      arrowWrap.className = 'cuc-cursor-arrow';
      arrowWrap.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none"><path d="M5.5 3.2L18.8 11.4L12.6 13.0L9.6 19.2L5.5 3.2Z" fill="#18181B" stroke="#FFFFFF" stroke-width="1.8" stroke-linejoin="round"/></svg>';
      const cursorTag = document.createElement('span');
      cursorTag.className = 'cuc-cursor-tag';
      cursorTag.textContent = '正在浏览网页';
      cursorEl.appendChild(arrowWrap);
      cursorEl.appendChild(cursorTag);

      const rippleEl = document.createElement('div');
      rippleEl.className = 'cuc-cursor-ripple';

      shadow.appendChild(styleEl);
      shadow.appendChild(canvas);
      shadow.appendChild(rippleEl);
      shadow.appendChild(cursorEl);
      shadow.appendChild(capsule);
      mountRoot.appendChild(host);

      const DEFAULT_LABELS = {
        observe: '正在观察网页',
        list: '正在提取列表',
        detail: '正在抓取正文',
        human: '等待人工完成验证',
        done: '本页采集完成',
        idle: '',
      };
      const STAGE_BADGES = {
        observe: 'AI 接管中',
        list: '提取中',
        detail: '采正文中',
        human: '待你操作',
        done: '已完成',
        idle: '',
      };

      const VERT_SRC = [
        '#version 300 es',
        'precision highp float;',
        'const vec2 POS[3] = vec2[3](vec2(-1.0,-1.0),vec2(3.0,-1.0),vec2(-1.0,3.0));',
        'out vec2 vUv;',
        'void main(){',
        '  vec2 p = POS[gl_VertexID];',
        '  vUv = p * 0.5 + 0.5;',
        '  gl_Position = vec4(p, 0.0, 1.0);',
        '}',
      ].join('\\n');

      const FRAG_SRC = [
        '#version 300 es',
        'precision highp float;',
        'in vec2 vUv;',
        'out vec4 fragColor;',
        'uniform vec2 uRes;',
        'uniform float uTime;',
        'uniform float uAlpha;',
        'uniform float uDark;',
        'uniform float uSweep;',
        'uniform float uDoneWave;',
        'uniform vec3 uStageMix;',
        'uniform vec2 uTrail[10];',
        'uniform float uTrailActive;',
        'float hash21(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}',
        'float noise(vec2 p){',
        '  vec2 i=floor(p); vec2 f=fract(p); vec2 u=f*f*(3.0-2.0*f);',
        '  return mix(mix(hash21(i),hash21(i+vec2(1.0,0.0)),u.x),mix(hash21(i+vec2(0.0,1.0)),hash21(i+vec2(1.0,1.0)),u.x),u.y);',
        '}',
        'float fbm(vec2 p){',
        '  float v=0.0; float a=0.5; mat2 m=mat2(0.8,0.6,-0.6,0.8);',
        '  for(int i=0;i<4;i++){v+=a*noise(p); p=m*p*2.02; a*=0.5;}',
        '  return v;',
        '}',
        'vec3 palCobaltAurora(float t){',
        '  vec3 cA=vec3(0.031,0.502,0.969);', // #0880F7
        '  vec3 cB=vec3(0.251,0.839,0.925);', // #40D6EC
        '  vec3 cC=vec3(0.408,0.361,1.000);', // #685CFF
        '  float x=fract(t)*3.0; float f=smoothstep(0.0,1.0,fract(x));',
        '  if(x<1.0) return mix(cA,cB,f);',
        '  if(x<2.0) return mix(cB,cC,f);',
        '  return mix(cC,cA,f);',
        '}',
        'vec3 palChampagneAmber(float t){',
        '  vec3 a0=vec3(0.895,0.505,0.060);',
        '  vec3 a1=vec3(0.975,0.665,0.145);',
        '  vec3 a2=vec3(0.992,0.845,0.380);',
        '  float x=fract(t)*3.0; float f=smoothstep(0.0,1.0,fract(x));',
        '  if(x<1.0) return mix(a0,a1,f);',
        '  if(x<2.0) return mix(a1,a2,f);',
        '  return mix(a2,a0,f);',
        '}',
        'vec3 palSereneEmerald(float t){',
        '  vec3 e0=vec3(0.055,0.645,0.460);',
        '  vec3 e1=vec3(0.115,0.775,0.565);',
        '  vec3 e2=vec3(0.485,0.925,0.755);',
        '  float x=fract(t)*3.0; float f=smoothstep(0.0,1.0,fract(x));',
        '  if(x<1.0) return mix(e0,e1,f);',
        '  if(x<2.0) return mix(e1,e2,f);',
        '  return mix(e2,e0,f);',
        '}',
        'void main(){',
        '  if(uAlpha<=0.001){fragColor=vec4(0.0);return;}',
        '  vec2 px=vUv*uRes;',
        '  float dLeft=px.x; float dRight=uRes.x-px.x; float dTop=uRes.y-px.y; float dBottom=px.y;',
        '  float edgeDist=min(min(dLeft,dRight),min(dTop,dBottom));',
        '  float cornerDist=length(vec2(min(dLeft,dRight),min(dTop,dBottom)));',
        '  vec2 centered=(vUv-0.5)*vec2(uRes.x/max(1.0,uRes.y),1.0);',
        '  float perimAngle=atan(centered.y,centered.x)/6.2831853+0.5;',
        '  float slowT=uTime*0.12;',
        '  float n1=fbm(vUv*vec2(2.6,1.9)+vec2(slowT*0.95,-slowT*0.70));',
        '  float n2=fbm(vUv*vec2(4.4,3.2)-vec2(slowT*0.80,slowT*0.60)+n1*0.65);',
        '  float outerRamp=0.58+0.42*sin((vUv.y-slowT*1.35)*6.2831853+n1*1.4);',
        '  float innerRamp=0.58+0.42*sin((vUv.y+slowT*1.10)*6.2831853-n2*1.2);',
        '  float colT=perimAngle-slowT*0.85+n1*0.22;',
        '  vec3 baseCol=palCobaltAurora(colT)*uStageMix.x+palChampagneAmber(colT+slowT*0.35)*uStageMix.y+palSereneEmerald(colT)*uStageMix.z;',
        // Startup curved wavefront sweep (0..1 over ~1.15s) that reveals the edge halo as it passes
        '  float sweepActive=step(0.001,uSweep)*step(uSweep,0.999);',
        '  float bend=0.055*sin(vUv.x*5.2+uTime*1.8)+0.032*sin(vUv.x*11.0-uTime*1.2);',
        '  float sweepCoord=(1.0-vUv.y)*0.72+vUv.x*0.28+bend;',
        '  float sweepFront=uSweep*1.35-0.15;',
        '  float sweepReveal=mix(1.0,smoothstep(sweepFront+0.08,sweepFront-0.18,sweepCoord),sweepActive);',
        '  float distToFront=sweepCoord-sweepFront;',
        '  float sweepLead=exp(-pow(max(0.0,distToFront)/0.045,2.0));',
        '  float sweepTail=exp(-pow(max(0.0,-distToFront)/(0.12+0.045*n2),2.0));',
        '  float sweepBand=(distToFront>=0.0?sweepLead:sweepTail)*sin(clamp(uSweep,0.0,1.0)*3.14159)*sweepActive;',
        '  vec3 sweepPalette=mix(palCobaltAurora(vUv.x*0.8+uSweep*0.6),palSereneEmerald(vUv.x*0.8+uSweep*0.6),clamp(uStageMix.z,0.0,1.0));',
        '  vec3 sweepCol=mix(sweepPalette,vec3(0.95,0.985,1.0),pow(sweepBand,2.2)*0.72);',
        '  float rimBoost=sweepBand*0.55;',
        // Dual-layer velvet edge halo + crisp optical rim + corner bloom
        '  float breath=0.92+0.08*sin(uTime*1.25);',
        '  float dMod=max(0.0,edgeDist-(n1-0.5)*10.0);',
        '  float opticalRim=exp(-pow(edgeDist/2.2,1.55))*(0.85+0.25*innerRamp);',
        '  float outerGlow=pow(clamp(1.0-dMod/48.0,0.0,1.0),2.2)*outerRamp;',
        '  float cornerBloom=pow(clamp(1.0-cornerDist/92.0,0.0,1.0),2.5)*0.24;',
        '  float glint=pow(0.5+0.5*sin((perimAngle-slowT*1.15)*6.2831853*2.0+n2*1.9),2.6);',
        // Done emerald exhale wave
        '  float waveDiag=vUv.x*0.5+(1.0-vUv.y)*0.5;',
        '  float exhaleBand=exp(-pow((waveDiag-uDoneWave*1.15)/0.16,2.0))*sin(uDoneWave*3.14159);',
        '  float exhaleBoost=exhaleBand*(outerGlow+opticalRim*0.7)*0.82;',
        '  float edgeSafety=smoothstep(68.0,22.0,edgeDist);',
        '  float edgeAlpha=(opticalRim*0.76+outerGlow*0.58+cornerBloom+exhaleBoost+rimBoost*opticalRim)*breath*edgeSafety*sweepReveal;',
        '  vec3 edgeCol=mix(baseCol,vec3(0.93,0.97,1.0),opticalRim*(0.24+0.34*glint));',
        // Subtle stardust dot-grid illuminated ONLY along the gliding AI Ghost Cursor trail
        '  float dotAlpha=0.0;',
        '  vec3 dotCol=mix(palCobaltAurora(colT+0.25),palSereneEmerald(colT+0.25),clamp(uStageMix.z,0.0,1.0));',
        '  if(uTrailActive>0.01){',
        '    float pitch=16.0;',
        '    vec2 cell=floor(px/pitch);',
        '    vec2 cellCenter=(cell+0.5)*pitch;',
        '    vec2 local=abs(px-cellCenter);',
        '    float trailEnergy=0.0;',
        '    for(int i=0;i<10;i++){',
        '      vec2 tp=uTrail[i];',
        '      if(tp.x>0.0){',
        '        float decay=1.0-float(i)*0.095;',
        '        float rad=mix(46.0,96.0,decay);',
        '        vec2 d=cellCenter-tp;',
        '        trailEnergy+=exp(-dot(d,d)/(rad*rad))*decay;',
        '      }',
        '    }',
        '    float edgeFade=smoothstep(14.0,52.0,edgeDist);',
        '    float twinkle=0.65+0.35*sin(uTime*3.2+hash21(cell)*6.28318);',
        '    float dotSize=mix(1.0,2.2,clamp(trailEnergy,0.0,1.0));',
        '    float dotShape=1.0-smoothstep(dotSize-0.6,dotSize+0.6,max(local.x,local.y));',
        '    float dotStageEnable=max(uStageMix.x,uStageMix.z);',
        '    dotAlpha=dotShape*clamp(trailEnergy*0.36,0.0,0.42)*twinkle*edgeFade*uTrailActive*dotStageEnable;',
        '  }',
        // Gentle bottom scrim grounding the Obsidian Glass HUD
        '  float bottomScrim=pow(clamp(1.0-vUv.y/0.16,0.0,1.0),2.4)*0.11*smoothstep(0.0,0.35,abs(vUv.x-0.5)<0.35?1.0:0.4);',
        '  float totalAlpha=edgeAlpha*mix(0.96,1.12,uDark)+sweepBand*0.34+dotAlpha;',
        '  vec3 premul=edgeCol*(edgeAlpha*mix(0.96,1.12,uDark))+sweepCol*(sweepBand*0.34)+dotCol*dotAlpha;',
        // Blend bottom scrim cleanly underneath luminous glow
        '  float outA=clamp((totalAlpha+bottomScrim*(1.0-clamp(totalAlpha,0.0,1.0)))*uAlpha,0.0,0.92);',
        '  vec3 outPremul=(premul+vec3(0.03,0.05,0.09)*bottomScrim*(1.0-clamp(totalAlpha,0.0,1.0)))*uAlpha;',
        '  fragColor=vec4(outPremul,outA);',
        '}',
      ].join('\\n');

      function initWebGL(el) {
        let gl = null;
        try {
          gl = el.getContext('webgl2', {
            alpha: true,
            antialias: false,
            depth: false,
            stencil: false,
            premultipliedAlpha: true,
            preserveDrawingBuffer: false,
            powerPreference: 'low-power',
          });
        } catch {
          gl = null;
        }
        if (!gl) return null;
        function compile(type, src) {
          const sh = gl.createShader(type);
          if (!sh) return null;
          gl.shaderSource(sh, src);
          gl.compileShader(sh);
          if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
            gl.deleteShader(sh);
            return null;
          }
          return sh;
        }
        const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
        const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
        if (!vs || !fs) return null;
        const prog = gl.createProgram();
        if (!prog) return null;
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
          gl.deleteProgram(prog);
          return null;
        }
        const vao = gl.createVertexArray();
        const u = {
          uRes: gl.getUniformLocation(prog, 'uRes'),
          uTime: gl.getUniformLocation(prog, 'uTime'),
          uAlpha: gl.getUniformLocation(prog, 'uAlpha'),
          uDark: gl.getUniformLocation(prog, 'uDark'),
          uSweep: gl.getUniformLocation(prog, 'uSweep'),
          uDoneWave: gl.getUniformLocation(prog, 'uDoneWave'),
          uStageMix: gl.getUniformLocation(prog, 'uStageMix'),
          uTrail: gl.getUniformLocation(prog, 'uTrail[0]'),
          uTrailActive: gl.getUniformLocation(prog, 'uTrailActive'),
        };
        gl.useProgram(prog);
        gl.clearColor(0, 0, 0, 0);
        return { gl, prog, vao, u };
      }

      const glState = initWebGL(canvas);
      const ctx2d = glState ? null : canvas.getContext('2d');

      function parseBgLuminance(el) {
        if (!el) return null;
        try {
          const bg = window.getComputedStyle(el).backgroundColor;
          const m = bg && bg.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/);
          if (!m) return null;
          const a = m[4] === undefined ? 1 : parseFloat(m[4]);
          if (a < 0.25) return null;
          const r = parseInt(m[1], 10);
          const g = parseInt(m[2], 10);
          const b = parseInt(m[3], 10);
          return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        } catch {
          return null;
        }
      }

      function detectDarkPage() {
        const bLum = parseBgLuminance(document.body);
        if (bLum !== null) return bLum < 0.42;
        const hLum = parseBgLuminance(document.documentElement);
        if (hLum !== null) return hLum < 0.42;
        return false;
      }

      let stage = initPayload.stage || 'observe';
      let mode = initPayload.mode === 'plugin' ? 'plugin' : 'ai';
      let fadingOut = false;
      let destroyed = false;
      let rafId = 0;
      let hardCleanupTimer = 0;
      let doneFadeTimer = 0;
      let isDark = detectDarkPage();
      let lastDarkCheck = performance.now();

      let alphaCur = 0;
      const initPlugin = mode === 'plugin' && stage !== 'human';
      let wCool = stage === 'human' || stage === 'done' || initPlugin ? 0 : 1;
      let wAmb = stage === 'human' ? 1 : 0;
      let wEm = stage === 'done' || initPlugin ? 1 : 0;
      let doneWaveProg = 0;
      let doneWaveActive = stage === 'done';

      function clearTimers() {
        if (hardCleanupTimer) {
          clearTimeout(hardCleanupTimer);
          hardCleanupTimer = 0;
        }
        if (doneFadeTimer) {
          clearTimeout(doneFadeTimer);
          doneFadeTimer = 0;
        }
      }

      let curX = Math.max(80, Math.round((window.innerWidth || 960) * 0.68));
      let curY = Math.max(80, Math.round((window.innerHeight || 640) * 0.28));
      let targetX = curX;
      let targetY = curY;
      let manualCursorUntil = 0;

      function triggerRipple(rx, ry) {
        rippleEl.style.left = Math.round(rx) + 'px';
        rippleEl.style.top = Math.round(ry) + 'px';
        rippleEl.classList.remove('pop');
        void rippleEl.offsetWidth;
        rippleEl.classList.add('pop');
      }

      function applyCapsule(nextStage, label, progress, nextMode) {
        if (nextStage === 'idle' || fadingOut) {
          capsule.classList.remove('visible');
          capsule.classList.add('hidden');
          cursorEl.classList.remove('visible');
          return;
        }
        const activeMode = nextMode === 'plugin' ? 'plugin' : 'ai';
        const isPluginUi = activeMode === 'plugin' && nextStage !== 'human' && nextStage !== 'done';
        const text =
          (label && String(label).trim()) ||
          DEFAULT_LABELS[nextStage] ||
          (isPluginUi ? '本地插件运行中' : 'AI 运行中');
        const prog = progress ? String(progress).trim() : '';
        labelEl.textContent = text;
        if (nextStage === 'human') {
          subEl.textContent = prog ? ('等待人工操作 · ' + prog) : '请直接在本页完成登录或验证';
        } else if (nextStage === 'done') {
          subEl.textContent = prog
            ? ((activeMode === 'plugin' ? '0-Token 本地完成 · ' : 'AI 采集完成 · ') + prog)
            : (activeMode === 'plugin' ? '0-Token 本地插件完成 · 数据已同步' : '数据已同步至结果台');
        } else if (isPluginUi) {
          subEl.textContent = prog
            ? ('0-Token 本地插件 · ' + prog)
            : '0-Token 本地插件运行中 · 0 AI 消耗';
        } else {
          subEl.textContent = prog ? ('AI 正在操控网页 · ' + prog) : 'AI 正在自主操控网页';
        }
        badgeEl.textContent = isPluginUi ? '0 Token' : (STAGE_BADGES[nextStage] || '运行中');
        capsule.classList.toggle('human', nextStage === 'human');
        capsule.classList.toggle('done', nextStage === 'done');
        capsule.classList.toggle('plugin', isPluginUi);
        rippleEl.classList.toggle('plugin', isPluginUi);
        spinWrap.innerHTML = nextStage === 'done' ? CHECK_SVG : SPINNER_SVG;
        capsule.classList.remove('hidden');
        capsule.classList.add('visible');

        const showCursor = nextStage === 'observe' || nextStage === 'list' || nextStage === 'detail';
        if (showCursor) {
          if (performance.now() > manualCursorUntil) {
            cursorTag.textContent = text.slice(0, 18);
          }
          cursorEl.classList.add('visible');
        } else {
          cursorEl.classList.remove('visible');
        }
      }

      function teardown() {
        if (destroyed) return;
        destroyed = true;
        clearTimers();
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        window.removeEventListener('resize', onResize);
        if (glState) {
          try {
            const { gl, prog, vao } = glState;
            if (vao) gl.deleteVertexArray(vao);
            if (prog) gl.deleteProgram(prog);
            const loseExt = gl.getExtension('WEBGL_lose_context');
            if (loseExt) loseExt.loseContext();
          } catch {}
        }
        try {
          if (host.parentNode) host.parentNode.removeChild(host);
        } catch {}
        try {
          if (window.__cucAiVeilCtrl === ctrl) {
            delete window.__cucAiVeilCtrl;
          }
        } catch {}
      }

      function scheduleStageTimers(nextStage) {
        clearTimers();
        if (nextStage === 'done') {
          doneFadeTimer = setTimeout(() => {
            if (destroyed || stage !== 'done') return;
            fadingOut = true;
            capsule.classList.remove('visible');
            capsule.classList.add('hidden');
          }, 1480);
          // Hard fallback in case rAF is throttled when browser view is hidden
          hardCleanupTimer = setTimeout(() => {
            if (!destroyed && stage === 'done') teardown();
          }, 2200);
        } else if (nextStage === 'idle') {
          fadingOut = true;
          capsule.classList.remove('visible');
          capsule.classList.add('hidden');
          hardCleanupTimer = setTimeout(() => {
            if (!destroyed && stage === 'idle') teardown();
          }, 420);
        }
      }

      let vpW = Math.max(1, window.innerWidth || 1);
      let vpH = Math.max(1, window.innerHeight || 1);
      function onResize() {
        vpW = Math.max(1, window.innerWidth || 1);
        vpH = Math.max(1, window.innerHeight || 1);
      }
      window.addEventListener('resize', onResize, { passive: true });

      function drawCanvas2DFallback(w, h, dpr, elapsed, focusY) {
        if (!ctx2d) return;
        ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx2d.clearRect(0, 0, w, h);
        if (alphaCur <= 0.004) return;

        const breath = (0.92 + 0.08 * Math.sin(elapsed * 1.15)) * (isDark ? 1.12 : 0.94);
        const a = Math.min(0.94, alphaCur * breath);
        const mixColor = (cool, amb, em) => [
          Math.round(cool[0] * wCool + amb[0] * wAmb + em[0] * wEm),
          Math.round(cool[1] * wCool + amb[1] * wAmb + em[1] * wEm),
          Math.round(cool[2] * wCool + amb[2] * wAmb + em[2] * wEm),
        ];
        const phase = 0.5 + 0.5 * Math.sin(elapsed * 0.55);
        const cA = mixColor(
          [37 + Math.round(62 * phase), 99 + Math.round(3 * phase), 235 + Math.round(6 * phase)],
          [217, 119, 6],
          [5, 150, 105]
        );
        const cB = mixColor(
          [129 + Math.round(57 * (1 - phase)), 140 + Math.round(90 * (1 - phase)), 248],
          [245, 158, 11],
          [16, 185, 129]
        );
        const rgba = (c, op) => 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + (op * a).toFixed(4) + ')';

        ctx2d.save();
        const mist = 42;
        const fillEdge = (g, rx, ry, rw, rh) => {
          g.addColorStop(0, rgba(cA, 0.56));
          g.addColorStop(0.26, rgba(cB, 0.30));
          g.addColorStop(0.62, rgba(cB, 0.08));
          g.addColorStop(1, rgba(cB, 0));
          ctx2d.fillStyle = g;
          ctx2d.fillRect(rx, ry, rw, rh);
        };
        // Flush 4-edge lush volumetric periwinkle mist (Ego-style soft feathered inner halo)
        fillEdge(ctx2d.createLinearGradient(0, 0, 0, mist), 0, 0, w, mist);
        fillEdge(ctx2d.createLinearGradient(0, h, 0, Math.max(0, h - mist)), 0, Math.max(0, h - mist), w, mist);
        fillEdge(ctx2d.createLinearGradient(0, 0, mist, 0), 0, 0, mist, h);
        fillEdge(ctx2d.createLinearGradient(w, 0, Math.max(0, w - mist), 0), Math.max(0, w - mist), 0, mist, h);

        // Soft corner volumetric bloom
        const corners = [[0, 0], [w, 0], [0, h], [w, h]];
        for (const [cx, cy] of corners) {
          const cg = ctx2d.createRadialGradient(cx, cy, 0, cx, cy, 86);
          cg.addColorStop(0, rgba(cA, 0.24));
          cg.addColorStop(0.55, rgba(cB, 0.08));
          cg.addColorStop(1, rgba(cB, 0));
          ctx2d.fillStyle = cg;
          ctx2d.fillRect(cx === 0 ? 0 : Math.max(0, w - 86), cy === 0 ? 0 : Math.max(0, h - 86), 86, 86);
        }

        // Flush 1.5px luminous glass rim around all 4 viewport edges
        const rimG = ctx2d.createLinearGradient(0, 0, w, h);
        rimG.addColorStop(0, rgba(cA, 0.72));
        rimG.addColorStop(0.45, rgba(cB, 0.78));
        rimG.addColorStop(0.75, rgba([235, 244, 255], 0.82));
        rimG.addColorStop(1, rgba(cA, 0.72));
        ctx2d.strokeStyle = rimG;
        ctx2d.lineWidth = 1.6;
        ctx2d.strokeRect(0.8, 0.8, Math.max(0, w - 1.6), Math.max(0, h - 1.6));

        // Gentle emerald exhale pulse on done
        if (doneWaveActive && doneWaveProg > 0 && doneWaveProg < 1) {
          const ex = Math.sin(doneWaveProg * Math.PI) * 0.42;
          ctx2d.strokeStyle = 'rgba(110,231,183,' + (ex * a).toFixed(4) + ')';
          ctx2d.lineWidth = 2.2;
          ctx2d.strokeRect(1.1, 1.1, Math.max(0, w - 2.2), Math.max(0, h - 2.2));
        }
        ctx2d.restore();
      }

      const tStart = performance.now();
      let tPrev = tStart;
      let sweepProg = 0.001;
      const trailData = new Float32Array(20);
      for (let i = 0; i < 20; i++) trailData[i] = -1000;
      let lastTrailSample = 0;

      function renderFrame(now) {
        if (destroyed) return;
        rafId = requestAnimationFrame(renderFrame);

        const dt = Math.min(0.05, Math.max(0.001, (now - tPrev) / 1000));
        tPrev = now;
        const elapsed = (now - tStart) / 1000;

        if (now - lastDarkCheck > 2000) {
          lastDarkCheck = now;
          isDark = detectDarkPage();
        }

        // 1.15s startup luminous wavefront sweep
        if (sweepProg > 0 && sweepProg < 1) {
          sweepProg = Math.min(1, sweepProg + dt / 1.15);
        }

        // Smooth gliding AI ghost cursor (patrols calmly when observing, snaps to real targets on click/fill)
        const cursorActive = (stage === 'observe' || stage === 'list' || stage === 'detail') && !fadingOut;
        if (cursorActive) {
          if (now > manualCursorUntil) {
            const patrolX = vpW * (0.58 + 0.16 * Math.sin(elapsed * 0.42));
            const patrolY = vpH * (0.32 + 0.14 * Math.sin(elapsed * 0.68 + 0.9));
            targetX = Math.max(56, Math.min(vpW - 170, patrolX));
            targetY = Math.max(56, Math.min(vpH - 110, patrolY));
          }
          const ease = Math.min(1, dt * 6.5);
          curX += (targetX - curX) * ease;
          curY += (targetY - curY) * ease;
          cursorEl.style.transform = 'translate3d(' + curX.toFixed(1) + 'px,' + curY.toFixed(1) + 'px,0)';
          if (now - lastTrailSample > 42) {
            lastTrailSample = now;
            for (let i = 18; i >= 2; i -= 2) {
              trailData[i] = trailData[i - 2];
              trailData[i + 1] = trailData[i - 1];
            }
            // WebGL origin is bottom-left, DOM cursor is top-left
            trailData[0] = curX;
            trailData[1] = Math.max(0, vpH - curY);
          }
        }

        const targetAlpha = fadingOut || stage === 'idle' ? 0.0 : stage === 'done' ? 0.68 : 1.0;
        const fadeSpeed = fadingOut ? 6.2 : 3.8;
        alphaCur += (targetAlpha - alphaCur) * Math.min(1, dt * fadeSpeed);

        if ((fadingOut || stage === 'idle') && alphaCur <= 0.006) {
          teardown();
          return;
        }

        if (doneWaveActive) {
          doneWaveProg = Math.min(1, doneWaveProg + dt * 0.72);
          if (doneWaveProg >= 1) doneWaveActive = false;
        }

        const isHuman = stage === 'human';
        const isDone = stage === 'done';
        const isPlugin = mode === 'plugin' && !isHuman;
        wCool += ((isHuman || isDone || isPlugin ? 0 : 1) - wCool) * Math.min(1, dt * 3.2);
        wAmb += ((isHuman ? 1 : 0) - wAmb) * Math.min(1, dt * 3.2);
        wEm += ((isDone || isPlugin ? 1 : 0) - wEm) * Math.min(1, dt * 3.2);

        const focusY = 0.44 + 0.22 * Math.sin(elapsed * 0.36);

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = vpW;
        const h = vpH;
        // Render WebGL2 aura cleanly at 0.75x DPR (buttery wide bloom with ~45% lower GPU fill cost)
        const glScale = glState ? Math.min(dpr, 1.0) : dpr;
        const pw = Math.max(1, Math.round(w * glScale));
        const ph = Math.max(1, Math.round(h * glScale));
        if (canvas.width !== pw || canvas.height !== ph) {
          canvas.width = pw;
          canvas.height = ph;
        }

        if (glState) {
          const { gl, vao, u } = glState;
          gl.viewport(0, 0, pw, ph);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.uniform2f(u.uRes, w, h);
          gl.uniform1f(u.uTime, elapsed);
          gl.uniform1f(u.uAlpha, alphaCur);
          gl.uniform1f(u.uDark, isDark ? 1.0 : 0.0);
          gl.uniform1f(u.uSweep, sweepProg);
          gl.uniform1f(u.uDoneWave, doneWaveProg);
          gl.uniform3f(u.uStageMix, wCool, wAmb, wEm);
          if (u.uTrail) gl.uniform2fv(u.uTrail, trailData);
          if (u.uTrailActive) gl.uniform1f(u.uTrailActive, cursorActive ? 1.0 : 0.0);
          gl.bindVertexArray(vao);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          gl.bindVertexArray(null);
        } else {
          drawCanvas2DFallback(w, h, dpr, elapsed, focusY);
        }
      }

      const ctrl = {
        update(next) {
          if (destroyed || !next) return;
          const nextStage = next.stage || 'idle';
          if (typeof next.tempHidden === 'boolean') {
            host.style.display = next.tempHidden ? 'none' : '';
          }
          if (nextStage === 'idle') {
            stage = 'idle';
            scheduleStageTimers('idle');
            return;
          }
          const wasDone = stage === 'done';
          stage = nextStage;
          if (next.mode === 'plugin' || next.mode === 'ai') {
            mode = next.mode;
          }
          fadingOut = false;
          if (nextStage === 'done') {
            if (!wasDone) {
              doneWaveProg = 0;
              doneWaveActive = true;
            }
            scheduleStageTimers('done');
          } else {
            doneWaveActive = false;
            doneWaveProg = 0;
            clearTimers();
          }
          applyCapsule(nextStage, next.label, next.progress, mode);
        },
        setTempHidden(hidden) {
          if (destroyed) return;
          host.style.display = hidden ? 'none' : '';
        },
        moveCursor(x, y, tagText, clickPulse) {
          if (destroyed) return;
          const clampedX = Math.max(24, Math.min(vpW - 40, Number(x) || vpW * 0.5));
          const clampedY = Math.max(24, Math.min(vpH - 40, Number(y) || vpH * 0.4));
          targetX = clampedX;
          targetY = clampedY;
          manualCursorUntil = performance.now() + 2600;
          if (tagText && String(tagText).trim()) {
            cursorTag.textContent = String(tagText).trim().slice(0, 22);
          }
          if (stage === 'observe' || stage === 'list' || stage === 'detail') {
            cursorEl.classList.add('visible');
          }
          if (clickPulse) {
            triggerRipple(clampedX, clampedY);
          }
        },
        teardown,
      };

      try {
        Object.defineProperty(window, '__cucAiVeilCtrl', {
          value: ctrl,
          configurable: true,
          writable: true,
          enumerable: false,
        });
      } catch {
        window.__cucAiVeilCtrl = ctrl;
      }

      if (stage === 'done') {
        scheduleStageTimers('done');
      }
      applyCapsule(stage, initPayload.label, initPayload.progress, mode);
      rafId = requestAnimationFrame(renderFrame);
      return true;
    } catch {
      return false;
    }
  })(${payloadJson})`;
}

export interface PluginExtractResult {
  pageType: 'list' | 'article';
  columns: ColumnDef[];
  rows: Record<string, string>[];
  article?: ArticleResult;
  matchedCount: number;
}

export interface ExtractedCommentItem {
  author?: string;
  content: string;
  time?: string;
  likes?: string;
  isReply?: boolean;
}

export interface DomInspectResult {
  ok: boolean;
  url: string;
  matchCount: number;
  scrolledIntoView?: boolean;
  iframes: Array<{
    index: number;
    id?: string;
    src: string;
    width: number;
    height: number;
    sameOrigin: boolean;
    textLength?: number;
    sampleText?: string;
  }>;
  matches: Array<{
    selector: string;
    tag: string;
    inShadowDom: boolean;
    inIframe?: string;
    visible: boolean;
    textLength: number;
    rect: { x: number; y: number; width: number; height: number };
    scrollableAncestor?: string;
    textSample: string;
    outerHtmlSample: string;
    childRepeatedSelectors?: Array<{ selector: string; count: number; sampleText: string }>;
  }>;
}

export interface DetailExtractResult {
  title: string;
  author?: string;
  publishedAt?: string;
  summary?: string;
  content: string;
  markdown: string;
  usedSelector?: string;
  usedSummarySelector?: string;
  extraFields?: Record<string, string>;
  comments?: ExtractedCommentItem[];
  commentCount?: string;
  commentsText?: string;
  usedCommentsSelector?: string;
  usedCommentItemSelector?: string;
  usedCommentScrollSelector?: string;
  paywallHint?: boolean;
  paywallNotice?: string;
}

export interface InteractiveElementInfo {
  uid: string;
  role: string;
  text: string;
  href?: string;
  region: 'header' | 'nav' | 'main' | 'sidebar' | 'footer' | 'modal';
  selector: string;
  selectorUnique?: boolean;
  tagName: string;
  inputType?: string;
}

export interface InteractiveSnapshotOptions {
  scope?: 'full' | 'viewport' | 'subtree';
  rootSelector?: string;
}

export interface InteractivePageSnapshot extends PageInspectionSnapshot {
  todayDate: string;
  interactiveElements: InteractiveElementInfo[];
  expandButtons: Array<{ uid: string; text: string; selector: string }>;
  scopeApplied?: string;
}

export interface ClickActionResult {
  ok: boolean;
  clickedText: string;
  selector: string;
  selectorUnique?: boolean;
  urlBefore: string;
  urlAfter: string;
  navigated: boolean;
  changedSnippet: string;
  error?: string;
}

export interface FillActionResult {
  ok: boolean;
  selector: string;
  selectorUnique?: boolean;
  urlBefore: string;
  urlAfter: string;
  navigated: boolean;
  error?: string;
}

export type PageSequenceStep =
  | { action: 'navigate'; url: string }
  | { action: 'fill'; uid?: string; selector?: string; text: string; submit?: boolean }
  | { action: 'click'; uid?: string; text?: string; selector?: string; label?: string }
  | {
      action: 'scroll';
      direction?: 'down' | 'up';
      times?: number;
      selector?: string;
      to_bottom?: boolean;
    }
  | { action: 'wait_selector'; selector: string; timeout_ms?: number }
  | { action: 'wait_ms'; ms: number };

export interface PageSequenceStepResult {
  index: number;
  action: PageSequenceStep['action'];
  ok: boolean;
  detail: string;
  navigated?: boolean;
  urlAfter?: string;
  error?: string;
}

export interface PageSequenceResult {
  ok: boolean;
  completedSteps: number;
  totalSteps: number;
  stoppedEarly: boolean;
  stopReason?: string;
  urlAfter: string;
  titleAfter: string;
  navigatedAny: boolean;
  stepResults: PageSequenceStepResult[];
  recordedPreActions: PluginPreAction[];
  snapshot?: InteractivePageSnapshot;
}

export interface PluginSelectorAuditResult {
  audited: boolean;
  reason?: string;
  sanitizedPlugin: WebHarvesterPlugin;
  itemCount: number;
  visibleItemCount: number;
  fieldHitRates: Record<string, string>;
  fixedPreActions: number;
  warnings: string[];
}

export interface RobotsAdvisoryResult {
  checked: boolean;
  disallowed: boolean;
  message?: string;
}

export interface PaginationStepResult {
  moved: boolean;
  reason?: string;
}

export function extractPolicyDomain(rawUrl?: string): string {
  if (!rawUrl) return '';
  try {
    const normalized = /^https?:\/\//i.test(rawUrl.trim())
      ? rawUrl.trim()
      : `https://${rawUrl.trim()}`;
    const host = new URL(normalized).hostname.toLowerCase().replace(/^www\./, '');
    if (!host || host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
    const parts = host.split('.').filter(Boolean);
    if (parts.length <= 2) return host;
    const lastTwo = parts.slice(-2).join('.');
    if (/^(?:com|net|org|gov|edu|ac|co)\.(?:cn|uk|jp|hk|tw|sg|au|kr)$/i.test(lastTwo)) {
      return parts.slice(-3).join('.');
    }
    return lastTwo;
  } catch {
    return '';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min: number, max: number): number {
  const lo = Math.max(200, Math.min(min, max));
  const hi = Math.max(lo, max);
  return Math.floor(lo + Math.random() * (hi - lo + 1));
}

function cleanUserAgent(rawUa: string): string {
  const cleaned = (rawUa || '')
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*web-harvester-studio\/[^\s]+/gi, '')
    .replace(/\s*cuc-robot-ai\/[^\s]+/gi, '')
    .replace(/\s*cuc\s+robot[^/]*\/[^\s]+/gi, '')
    .replace(/\s*自助爬虫助手\/[^\s]+/gi, '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return (
    cleaned ||
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
  );
}

export function normalizeTargetUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^about:/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export class BrowserEngine {
  private win: BrowserWindow | null = null;
  private view: WebContentsView | null = null;
  private visible = false;
  private lastBounds: BrowserBounds = { x: 0, y: 0, width: 1080, height: 720 };
  private pickerActive = false;
  private isLoading = false;
  private zoomFactor = 1.0;
  private readonly pickerPrefix = `__WH_PICK_${crypto.randomBytes(6).toString('hex')}__:`;
  private currentVeilState: {
    stage: AiVeilStage;
    label?: string;
    progress?: string;
    mode?: AiVeilMode;
  } = {
    stage: 'idle',
    mode: 'ai',
  };
  private veilCleanupTimer: ReturnType<typeof setTimeout> | null = null;
  private regionCaptureActive = false;
  private veilTempHiddenDepth = 0;
  private emitWindowEvents = true;
  private onStateChangeCb: ((state: BrowserState) => void) | null = null;
  private webviewId = 'main_stage';

  getWebviewId(): string {
    return this.webviewId;
  }

  setEmitWindowEvents(enabled: boolean): void {
    this.emitWindowEvents = Boolean(enabled);
  }

  attach(
    win: BrowserWindow,
    options?: {
      webviewId?: string;
      emitWindowEvents?: boolean;
      manageWindowClose?: boolean;
      onStateChange?: (state: BrowserState) => void;
    }
  ): void {
    this.win = win;
    this.webviewId = options?.webviewId?.trim() || 'main_stage';
    this.emitWindowEvents = options?.emitWindowEvents !== false;
    this.onStateChangeCb = options?.onStateChange || null;
    const userSession = session.fromPartition(USER_PARTITION);
    const chromeProfile = applyStealthToSession(userSession);

    const viewOpts: Record<string, unknown> = {
      webPreferences: {
        session: userSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
      ...(options?.webviewId ? { __webviewId: this.webviewId } : {}),
    };
    this.view = new WebContentsView(viewOpts as ConstructorParameters<typeof WebContentsView>[0]);

    const wc = this.view.webContents;
    const desktopUa = chromeProfile.userAgent || cleanUserAgent(wc.getUserAgent());
    userSession.setUserAgent(desktopUa, chromeProfile.sessionAcceptLanguages);
    wc.setUserAgent(desktopUa);

    this.view.setBackgroundColor('#FFFFFF');
    win.contentView.addChildView(this.view);
    this.view.setBounds(this.lastBounds);
    this.view.setVisible(false);
    this.visible = false;

    wc.setWindowOpenHandler((details) => {
      if (details.disposition === 'new-window') {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 680,
            height: 760,
            autoHideMenuBar: true,
            webPreferences: {
              session: userSession,
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          },
        };
      }
      if (details.url && /^https?:\/\//i.test(details.url)) {
        void wc.loadURL(details.url).catch(() => {});
      }
      return { action: 'deny' };
    });

    wc.on('did-start-loading', () => {
      this.isLoading = true;
      this.emitState();
    });

    wc.on('did-stop-loading', () => {
      this.isLoading = false;
      this.emitState();
    });

    wc.on('did-finish-load', () => {
      try {
        wc.setZoomFactor(this.zoomFactor);
      } catch {
        // Ignore zoom error on transitional page
      }
      this.emitState();
      if (this.pickerActive) {
        void this.applyElementPickerInPage(true).catch(() => {});
      }
      if (this.isAiVeilActive()) {
        void this.applyAiVeilToCurrentPage().catch(() => {});
      }
    });

    wc.on('did-navigate', () => {
      try {
        wc.setZoomFactor(this.zoomFactor);
      } catch {
        // Ignore zoom error on transitional page
      }
      this.emitState();
    });

    wc.on('did-navigate-in-page', () => {
      this.emitState();
    });

    wc.on('page-title-updated', () => {
      this.emitState();
    });

    wc.on('console-message', (details) => {
      const msg = typeof details?.message === 'string' ? details.message : '';
      if (msg.startsWith(this.pickerPrefix)) {
        const jsonText = msg.slice(this.pickerPrefix.length);
        try {
          const info = JSON.parse(jsonText) as PickedElementInfo;
          if (this.win && !this.win.isDestroyed()) {
            this.win.webContents.send(IPC_CHANNELS.BROWSER_ELEMENT_PICKED, info);
          }
        } catch {
          // Ignore malformed picker payload
        }
        return;
      }

      if (msg.startsWith(REGION_CAPTURE_PREFIX)) {
        const jsonText = msg.slice(REGION_CAPTURE_PREFIX.length);
        try {
          const regionContext = JSON.parse(jsonText) as RegionDomContext;
          void this.handleRegionCaptured(regionContext);
        } catch {
          // Ignore malformed region payload
        }
        return;
      }

      if (msg.startsWith(REGION_CAPTURE_CANCEL_PREFIX)) {
        this.regionCaptureActive = false;
        void this.syncAiVeilTempHidden().catch(() => {});
      }
    });

    if (options?.manageWindowClose !== false) {
      win.on('closed', () => {
        this.destroy();
      });
    }
  }

  destroy(): void {
    if (this.veilCleanupTimer) {
      clearTimeout(this.veilCleanupTimer);
      this.veilCleanupTimer = null;
    }
    this.currentVeilState = { stage: 'idle' };
    this.regionCaptureActive = false;
    this.veilTempHiddenDepth = 0;
    if (this.view) {
      try {
        if (this.win && !this.win.isDestroyed()) {
          this.win.contentView.removeChildView(this.view);
        }
      } catch {
        // Ignore teardown errors
      }
      try {
        if (!this.view.webContents.isDestroyed()) {
          this.view.webContents.close();
        }
      } catch {
        // Ignore teardown errors
      }
      this.view = null;
    }
    this.win = null;
  }

  private getWebContents(): Electron.WebContents {
    if (!this.view || this.view.webContents.isDestroyed()) {
      throw new Error('内置浏览器视图尚未就绪');
    }
    return this.view.webContents;
  }

  getState(): BrowserState {
    if (!this.view || this.view.webContents.isDestroyed()) {
      return {
        url: '',
        title: '',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        pickerActive: this.pickerActive,
        zoomFactor: this.zoomFactor,
      };
    }
    const wc = this.view.webContents;
    return {
      url: wc.getURL() || '',
      title: wc.getTitle() || '',
      isLoading: this.isLoading || wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      pickerActive: this.pickerActive,
      zoomFactor: this.zoomFactor,
    };
  }

  async setZoomFactor(factor: number): Promise<number> {
    const raw = Number.isFinite(factor) ? factor : 1.0;
    const clamped = Math.round(Math.min(2.0, Math.max(0.5, raw)) * 100) / 100;
    this.zoomFactor = clamped;

    if (this.view && !this.view.webContents.isDestroyed()) {
      this.view.webContents.setZoomFactor(clamped);
    }
    this.emitState();
    return clamped;
  }

  private emitState(): void {
    const state = this.getState();
    if (this.emitWindowEvents && this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IPC_CHANNELS.BROWSER_STATE_EVENT, state);
    }
    this.onStateChangeCb?.(state);
  }

  setBounds(bounds: BrowserBounds): void {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    const clean: BrowserBounds = {
      x: Math.max(0, Math.round(bounds.x || 0)),
      y: Math.max(0, Math.round(bounds.y || 0)),
      width: Math.max(0, Math.round(bounds.width || 0)),
      height: Math.max(0, Math.round(bounds.height || 0)),
    };
    if (clean.width >= 60 && clean.height >= 60) {
      this.lastBounds = clean;
      this.view.setBounds(clean);
    }
  }

  setVisible(visible: boolean): void {
    this.visible = Boolean(visible);
    if (!this.view || this.view.webContents.isDestroyed()) return;
    if (this.visible && this.lastBounds.width >= 60 && this.lastBounds.height >= 60) {
      this.view.setBounds(this.lastBounds);
    }
    this.view.setVisible(this.visible);
  }

  getCurrentUrl(): string {
    if (!this.view || this.view.webContents.isDestroyed()) return '';
    return this.view.webContents.getURL() || '';
  }

  getCurrentTitle(): string {
    if (!this.view || this.view.webContents.isDestroyed()) return '';
    return this.view.webContents.getTitle() || '';
  }

  getUserAgent(): string {
    if (!this.view || this.view.webContents.isDestroyed()) {
      return cleanUserAgent('');
    }
    return this.view.webContents.getUserAgent() || cleanUserAgent('');
  }

  async navigate(rawUrl: string, timeoutMs = 20_000): Promise<void> {
    const targetUrl = normalizeTargetUrl(rawUrl);
    if (!targetUrl) {
      throw new Error('请输入有效的目标网址');
    }


    const wc = this.getWebContents();

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let domReadySeen = false;
      let redirectResets = 0;
      let lastNavUrl = '';
      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      let maxTimer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (settleTimer) clearTimeout(settleTimer);
        if (maxTimer) clearTimeout(maxTimer);
        wc.removeListener('dom-ready', onDomReady);
        wc.removeListener('did-finish-load', onFinishLoad);
        wc.removeListener('did-fail-load', onFailLoad);
        wc.removeListener('did-navigate', onDidNavigate);
      };

      const finishOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const scheduleSettle = (ms: number) => {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(finishOk, ms);
      };

      const onDomReady = () => {
        if (settled) return;
        domReadySeen = true;
        // Wait at most 1400ms after dom-ready for SPA/body hydration — never hang 25s on ad pixels!
        scheduleSettle(redirectResets > 0 ? 1200 : 1400);
      };

      const onFinishLoad = () => {
        if (settled) return;
        // Full load finished early — return after brief 300ms paint/hydration beat
        scheduleSettle(300);
      };

      const onDidNavigate = (_event: Electron.Event, navUrl: string) => {
        if (settled) return;
        const cleanNav = (navUrl || '').split('#')[0];
        if (domReadySeen && redirectResets < 1 && cleanNav && cleanNav !== lastNavUrl) {
          redirectResets++;
          domReadySeen = false;
          if (settleTimer) {
            clearTimeout(settleTimer);
            settleTimer = null;
          }
        }
        if (cleanNav) lastNavUrl = cleanNav;
      };

      const onFailLoad = (
        _event: Electron.Event,
        errorCode: number,
        errorDescription: string,
        _validatedURL: string,
        isMainFrame: boolean
      ) => {
        if (settled || !isMainFrame) return;
        // Ignore ERR_ABORTED (-3) caused by 301/302/JS redirects
        if (errorCode === -3) return;
        finishErr(new Error(`页面加载失败 (${errorDescription || errorCode})`));
      };

      wc.on('dom-ready', onDomReady);
      wc.on('did-finish-load', onFinishLoad);
      wc.on('did-fail-load', onFailLoad);
      wc.on('did-navigate', onDidNavigate);

      maxTimer = setTimeout(finishOk, Math.max(3000, timeoutMs));

      // Trigger navigation without blocking on slow third-party ad subresources
      wc.loadURL(targetUrl).catch((err) => {
        const code = (err as { code?: string; errno?: number })?.code;
        const errno = (err as { errno?: number })?.errno;
        if (code === 'ERR_ABORTED' || errno === -3) return;
        if (!domReadySeen) {
          finishErr(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });

    this.emitState();
    if (this.isAiVeilActive()) {
      void this.applyAiVeilToCurrentPage().catch(() => {});
    }
  }

  isAiVeilActive(): boolean {
    return (
      this.currentVeilState.stage === 'observe' ||
      this.currentVeilState.stage === 'list' ||
      this.currentVeilState.stage === 'detail' ||
      this.currentVeilState.stage === 'human'
    );
  }

  async setAiVeilState(
    stage: AiVeilStage,
    label?: string,
    progress?: string,
    mode?: AiVeilMode
  ): Promise<void> {
    if (this.veilCleanupTimer) {
      clearTimeout(this.veilCleanupTimer);
      this.veilCleanupTimer = null;
    }

    const resolvedMode: AiVeilMode =
      mode ?? (stage === 'idle' ? 'ai' : this.currentVeilState.mode || 'ai');
    this.currentVeilState = { stage, label, progress, mode: resolvedMode };

    if (stage === 'done') {
      this.veilCleanupTimer = setTimeout(() => {
        this.veilCleanupTimer = null;
        if (this.currentVeilState.stage === 'done') {
          this.currentVeilState = { stage: 'idle', mode: 'ai' };
        }
      }, 2200);
    }

    await this.applyAiVeilToCurrentPage();
  }

  private async applyAiVeilToCurrentPage(): Promise<void> {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    const wc = this.view.webContents;
    const url = wc.getURL() || '';

    if (this.currentVeilState.stage === 'idle') {
      await wc
        .executeJavaScript(
          `(() => {
            try {
              const ctrl = window.__cucAiVeilCtrl;
              if (ctrl && typeof ctrl.update === 'function') {
                ctrl.update({ stage: 'idle' });
              } else {
                const h = document.getElementById(${JSON.stringify(AI_VEIL_HOST_ID)});
                if (h) h.remove();
              }
            } catch {}
          })()`,
          true
        )
        .catch(() => {});
      return;
    }

    if (!url || url === 'about:blank') return;

    const script = buildAiVeilInjectScript({
      stage: this.currentVeilState.stage,
      label: this.currentVeilState.label,
      progress: this.currentVeilState.progress,
      mode: this.currentVeilState.mode || 'ai',
      tempHidden: this.regionCaptureActive || this.veilTempHiddenDepth > 0,
    });
    await wc.executeJavaScript(script, true).catch(() => {});
  }

  private async syncAiVeilTempHidden(): Promise<void> {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    const shouldHide = this.regionCaptureActive || this.veilTempHiddenDepth > 0;
    await this.view.webContents
      .executeJavaScript(
        `((hide) => {
          try {
            const ctrl = window.__cucAiVeilCtrl;
            if (ctrl && typeof ctrl.setTempHidden === 'function') {
              ctrl.setTempHidden(hide);
            } else {
              const h = document.getElementById(${JSON.stringify(AI_VEIL_HOST_ID)});
              if (h) h.style.display = hide ? 'none' : '';
            }
          } catch {}
        })(${shouldHide ? 'true' : 'false'})`,
        true
      )
      .catch(() => {});
  }

  async goBack(): Promise<void> {
    const wc = this.getWebContents();
    if (wc.navigationHistory.canGoBack()) {
      wc.navigationHistory.goBack();
    }
  }

  async goForward(): Promise<void> {
    const wc = this.getWebContents();
    if (wc.navigationHistory.canGoForward()) {
      wc.navigationHistory.goForward();
    }
  }

  async reload(): Promise<void> {
    const wc = this.getWebContents();
    wc.reload();
  }

  async clearSessionData(): Promise<void> {
    const userSession = session.fromPartition(USER_PARTITION);
    await userSession.clearStorageData();
    await userSession.clearCache();
    this.emitState();
  }

  async smoothScroll(times = 2, returnToTop = false): Promise<void> {
    const steps = Math.max(1, Math.min(10, Math.floor(times)));

    const wc = this.getWebContents();
    for (let i = 0; i < steps; i++) {
      await wc
        .executeJavaScript(
          `(() => {
            const delta = Math.max(320, Math.floor(window.innerHeight * 0.72));
            window.scrollBy({ top: delta, behavior: 'smooth' });
            return { y: window.scrollY, h: document.documentElement.scrollHeight };
          })()`,
          true
        )
        .catch(() => null);
      await sleep(randomBetween(450, 750));
    }
    if (returnToTop) {
      await wc
        .executeJavaScript(`window.scrollTo({ top: 0, behavior: 'smooth' });`, true)
        .catch(() => null);
      await sleep(450);
    }
  }

  async captureScreenshotBase64(): Promise<string | undefined> {

    if (!this.view || this.view.webContents.isDestroyed()) return undefined;
    const shouldTemporarilyHideVeil = this.currentVeilState.stage !== 'idle';
    if (shouldTemporarilyHideVeil) {
      this.veilTempHiddenDepth++;
      await this.syncAiVeilTempHidden();
      await sleep(28);
    }
    try {
      const image = await this.view.webContents.capturePage();
      if (image.isEmpty()) return undefined;
      const size = image.getSize();
      const target =
        size.width > 1280 ? image.resize({ width: 1280, quality: 'good' }) : image;
      const jpegBuf = target.toJPEG(78);
      if (!jpegBuf || jpegBuf.length === 0) return undefined;
      return jpegBuf.toString('base64');
    } catch {
      return undefined;
    } finally {
      if (shouldTemporarilyHideVeil) {
        this.veilTempHiddenDepth = Math.max(0, this.veilTempHiddenDepth - 1);
        await this.syncAiVeilTempHidden();
      }
    }
  }

  async captureViewportScreenshot(): Promise<ChatImageAttachment | null> {

    if (!this.view || this.view.webContents.isDestroyed()) return null;
    const url = this.getCurrentUrl();
    if (!url || url === 'about:blank') return null;
    try {
      const b64 = await this.captureScreenshotBase64();
      if (!b64) return null;
      const title = this.getCurrentTitle();
      return {
        id: crypto.randomUUID(),
        dataUrl: `data:image/jpeg;base64,${b64}`,
        label: title ? `当前页面 · ${title.slice(0, 18)}` : '当前页面截屏',
        source: 'viewport',
      };
    } catch {
      return null;
    }
  }

  async checkRobotsAdvisory(rawUrl: string): Promise<RobotsAdvisoryResult> {
    try {
      const parsed = new URL(normalizeTargetUrl(rawUrl));
      const robotsUrl = `${parsed.origin}/robots.txt`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      try {
        const resp = await fetchWithSystemProxy(robotsUrl, {
          method: 'GET',
          signal: controller.signal,
          headers: { Accept: 'text/plain,*/*' },
        });
        if (!resp.ok) {
          return { checked: true, disallowed: false };
        }
        const text = await resp.text();
        const lines = text.split(/\r?\n/);
        let inWildcardAgent = false;
        const disallows: string[] = [];
        const allows: string[] = [];

        for (const rawLine of lines) {
          const line = rawLine.replace(/#.*$/, '').trim();
          if (!line) continue;
          const idx = line.indexOf(':');
          if (idx === -1) continue;
          const directive = line.slice(0, idx).trim().toLowerCase();
          const value = line.slice(idx + 1).trim();
          if (directive === 'user-agent') {
            inWildcardAgent = value === '*';
          } else if (inWildcardAgent && directive === 'disallow' && value) {
            disallows.push(value);
          } else if (inWildcardAgent && directive === 'allow' && value) {
            allows.push(value);
          }
        }

        const targetPath = parsed.pathname + parsed.search;
        const matchPrefix = (rule: string) => {
          if (rule === '/') return true;
          if (rule.includes('*')) {
            const regexStr =
              '^' + rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
            try {
              return new RegExp(regexStr).test(targetPath);
            } catch {
              return false;
            }
          }
          return targetPath.startsWith(rule);
        };

        const longestDisallow = disallows
          .filter(matchPrefix)
          .sort((a, b) => b.length - a.length)[0];
        const longestAllow = allows
          .filter(matchPrefix)
          .sort((a, b) => b.length - a.length)[0];

        if (longestDisallow && (!longestAllow || longestDisallow.length > longestAllow.length)) {
          return {
            checked: true,
            disallowed: true,
            message: `提示：站点 robots.txt 声明了 Disallow: ${longestDisallow}，请遵守目标网站使用条款并控制合理采集频率。`,
          };
        }
        return { checked: true, disallowed: false };
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return { checked: false, disallowed: false };
    }
  }

  async inspectPage(): Promise<PageInspectionSnapshot> {

    const wc = this.getWebContents();
    const script = `(() => {
      const IGNORE_CLASS_RE = /^(active|selected|current|hover|focus|open|opened|closed|show|shown|hide|hidden|visible|disabled|loading|loaded|first|last|odd|even|clearfix|ng-|v-|__wh|js-|is-|has-)/i;
      const HASH_CLASS_RE = /(^css-[a-z0-9]{4,}$|^sc-[a-z0-9]{5,}$|^_[a-z0-9]{6,}$|[0-9a-f]{7,}|\\[|\\]|\\/|:)/i;

      function cssEscape(str) {
        if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
          return CSS.escape(str);
        }
        return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
      }

      function isVisible(el) {
        if (!el || !(el instanceof Element)) return false;
        const style = window.getComputedStyle(el);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      function stableClasses(el) {
        if (!el || !el.classList) return [];
        const out = [];
        for (const cls of Array.from(el.classList)) {
          if (!cls || cls.length > 36) continue;
          if (IGNORE_CLASS_RE.test(cls)) continue;
          if (HASH_CLASS_RE.test(cls)) continue;
          if (/^[a-z]{1,2}-[0-9]+$/.test(cls)) continue;
          out.push(cls);
        }
        return out.slice(0, 3);
      }

      function isStableId(id) {
        if (!id || id.length > 40) return false;
        if (/[0-9]{5,}/.test(id)) return false;
        if (/^(ember|react|vue|radix|mui|headlessui|rc-)/i.test(id)) return false;
        return /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(id);
      }

      function buildUniqueSelector(el) {
        if (!el || !(el instanceof Element)) return '';
        const tag = el.tagName.toLowerCase();
        if (isStableId(el.id)) {
          const sel = '#' + cssEscape(el.id);
          try { if (document.querySelectorAll(sel).length === 1) return sel; } catch {}
        }
        const testId = el.getAttribute('data-testid') || el.getAttribute('data-qa');
        if (testId) {
          const sel = tag + '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
          try { if (document.querySelectorAll(sel).length === 1) return sel; } catch {}
        }
        const rel = el.getAttribute('rel');
        if (rel === 'next' && tag === 'a') {
          const sel = 'a[rel="next"]';
          try { if (document.querySelectorAll(sel).length === 1) return sel; } catch {}
        }
        const classes = stableClasses(el);
        if (classes.length > 0) {
          const sel = tag + '.' + classes.map(cssEscape).join('.');
          try { if (document.querySelectorAll(sel).length === 1) return sel; } catch {}
        }
        // Build short ancestor chain
        const parts = [];
        let cur = el;
        let depth = 0;
        while (cur && cur.nodeType === 1 && depth < 4) {
          const cTag = cur.tagName.toLowerCase();
          if (cTag === 'body' || cTag === 'html') break;
          if (isStableId(cur.id)) {
            parts.unshift('#' + cssEscape(cur.id));
            const joined = parts.join(' > ');
            try { if (document.querySelectorAll(joined).length === 1) return joined; } catch {}
          }
          const cClasses = stableClasses(cur);
          let part = cTag + (cClasses.length ? '.' + cClasses.slice(0, 2).map(cssEscape).join('.') : '');
          parts.unshift(part);
          const candidate = parts.join(' > ');
          try { if (document.querySelectorAll(candidate).length === 1) return candidate; } catch {}
          cur = cur.parentElement;
          depth++;
        }
        return parts.join(' > ') || tag;
      }

      function simplifyHtml(el, maxLen) {
        try {
          const clone = el.cloneNode(true);
          clone.querySelectorAll('script, style, svg, noscript, iframe, path, template').forEach((n) => n.remove());
          const keep = new Set(['class', 'id', 'href', 'src', 'title', 'alt', 'data-testid', 'rel', 'datetime']);
          const all = [clone, ...Array.from(clone.querySelectorAll('*'))];
          for (const node of all) {
            if (!(node instanceof Element)) continue;
            for (const attr of Array.from(node.attributes)) {
              if (!keep.has(attr.name.toLowerCase())) {
                node.removeAttribute(attr.name);
              } else if (attr.value && attr.value.length > 140) {
                node.setAttribute(attr.name, attr.value.slice(0, 140) + '...');
              }
            }
          }
          // Compact DOM pruning (lossless for CSS selectors & text):
          // 1) Remove empty non-void decorative nodes with zero text and no media/link descendants
          // 2) Unwrap unnamed generic <div>/<span> wrappers that have no attributes and a single element child
          const PRUNABLE_EMPTY = new Set(['div', 'span', 'i', 'b', 'em', 'strong', 'p', 'section', 'small']);
          for (let pass = 0; pass < 3; pass++) {
            let changed = false;
            const desc = Array.from(clone.querySelectorAll('*')).reverse();
            for (const node of desc) {
              if (!node.parentNode) continue;
              const tag = node.tagName.toLowerCase();
              if (
                PRUNABLE_EMPTY.has(tag) &&
                !node.querySelector('img, a, time, input, video, audio') &&
                !(node.textContent || '').replace(/[\\s\\u00A0\\u200B-\\u200D\\uFEFF]+/g, '')
              ) {
                node.remove();
                changed = true;
                continue;
              }
              if (
                (tag === 'div' || tag === 'span') &&
                node.attributes.length === 0 &&
                node.children.length === 1 &&
                Array.from(node.childNodes).every(
                  (cn) => cn.nodeType === 1 || !(cn.textContent || '').trim()
                )
              ) {
                node.replaceWith(node.children[0]);
                changed = true;
              }
            }
            if (!changed) break;
          }
          const html = clone.outerHTML.replace(/\\s+/g, ' ').trim();
          return html.length > maxLen ? html.slice(0, maxLen) + '...' : html;
        } catch {
          return '';
        }
      }

      // 0. Generic foreground modal / overlay detector (ARIA roles + CSS position:fixed geometry, zero site hardcoding)
      function detectActiveModal() {
        const candidates = [];
        const seen = new Set();

        const evaluateCandidate = (el, requireOverlayCheck) => {
          if (!el || seen.has(el) || !isVisible(el)) return;
          if (el.id && el.id.startsWith('__wh-')) return;
          if (el === document.body || el === document.documentElement) return;
          seen.add(el);
          const r = el.getBoundingClientRect();
          if (r.width < 320 || r.height < 260) return;
          if (r.bottom < 0 || r.top > window.innerHeight) return;
          const txt = (el.innerText || '').replace(/\\s+/g, ' ').trim();
          if (txt.length < 40) return;
          const st = window.getComputedStyle(el);
          const z = parseInt(st.zIndex || '0', 10) || 0;
          if (requireOverlayCheck) {
            const isFixedOverlay = st.position === 'fixed' && z >= 10 && r.height >= window.innerHeight * 0.35;
            const isAriaOrOverlay =
              el.tagName.toLowerCase() === 'dialog' ||
              el.getAttribute('role') === 'dialog' ||
              el.getAttribute('aria-modal') === 'true' ||
              Boolean(el.closest('dialog[open], [role="dialog"], [aria-modal="true"], [class*="modal" i], [class*="mask" i], [class*="overlay" i]'));
            if (!isFixedOverlay && !isAriaOrOverlay) return;
          }
          // Skip full-width thin navbars/headers
          if (r.height < 180 && r.width > window.innerWidth * 0.7) return;
          candidates.push({ el, txt, area: r.width * r.height, z });
        };

        // Pass 1: Standard ARIA / semantic overlay containers
        const modalSelectors = [
          'dialog[open]',
          '[role="dialog"]',
          '[aria-modal="true"]',
          '[class*="modal" i]',
          '[class*="dialog" i]',
          '[class*="drawer" i]',
          '[class*="mask" i]',
          '[class*="overlay" i]',
        ];
        for (const sel of modalSelectors) {
          let nodes = [];
          try { nodes = Array.from(document.querySelectorAll(sel)); } catch {}
          for (const el of nodes.slice(0, 60)) evaluateCandidate(el, true);
        }

        // Pass 2: Pure CSS geometry scan for fixed high-z overlays with arbitrary/obfuscated class names
        const bodyDirect = Array.from(document.querySelectorAll('body > div, body > section, body > aside, #app > div, #root > div, #__next > div')).slice(0, 120);
        for (const el of bodyDirect) {
          if (seen.has(el) || !isVisible(el)) continue;
          const st = window.getComputedStyle(el);
          const z = parseInt(st.zIndex || '0', 10) || 0;
          if (st.position === 'fixed' && z >= 10) {
            evaluateCandidate(el, true);
          }
        }

        if (candidates.length === 0) return null;
        // Pick topmost overlay, then drill down to the tightest inner panel holding >= 72% of its text
        candidates.sort((a, b) => b.z - a.z || b.txt.length - a.txt.length);
        let best = candidates[0];
        for (const c of candidates) {
          if (best.el.contains(c.el) && c.txt.length >= best.txt.length * 0.72) {
            best = c;
          }
        }
        // Further drill down through single-purpose mask wrappers into the actual content card
        let cur = best.el;
        let curLen = best.txt.length;
        for (let depth = 0; depth < 3; depth++) {
          const kids = Array.from(cur.children).filter((k) => isVisible(k));
          const dominant = kids.find((k) => {
            const kr = k.getBoundingClientRect();
            const kt = (k.innerText || '').replace(/\\s+/g, ' ').trim().length;
            return kr.width >= 320 && kr.height >= 260 && kt >= curLen * 0.78 && kr.width * kr.height < cur.getBoundingClientRect().width * cur.getBoundingClientRect().height * 0.96;
          });
          if (!dominant) break;
          cur = dominant;
          curLen = (cur.innerText || '').replace(/\\s+/g, ' ').trim().length;
        }
        return cur;
      }

      const activeModalEl = detectActiveModal();
      const activeModal = activeModalEl
        ? {
            selector: buildUniqueSelector(activeModalEl),
            textLength: (activeModalEl.innerText || '').replace(/\\s+/g, ' ').trim().length,
            sampleText: (activeModalEl.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1200),
          }
        : undefined;

      // 0b. Discover scrollable inner containers (crucial for modal comment scrollers like .note-scroller)
      const scrollableContainers = [];
      const scrollSeen = new Set();
      const scrollNodes = Array.from(
        (activeModalEl ? [activeModalEl, ...Array.from(activeModalEl.querySelectorAll('div, section, main, ul'))] : [])
          .concat(Array.from(document.querySelectorAll('div, section, main, aside')).slice(0, 900))
      );
      for (const el of scrollNodes) {
        if (scrollSeen.has(el) || !isVisible(el)) continue;
        scrollSeen.add(el);
        const st = window.getComputedStyle(el);
        if (!/(auto|scroll)/.test(st.overflowY || '')) continue;
        if (el.scrollHeight <= el.clientHeight + 24) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 160 || r.width < 200) continue;
        const sel = buildUniqueSelector(el);
        if (!sel) continue;
        const inModal = Boolean(activeModalEl && (activeModalEl === el || activeModalEl.contains(el)));
        scrollableContainers.push({
          selector: sel,
          inModal,
          scrollTop: Math.round(el.scrollTop || 0),
          scrollHeight: Math.round(el.scrollHeight || 0),
          clientHeight: Math.round(el.clientHeight || 0),
          textSample: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 180),
        });
      }
      scrollableContainers.sort((a, b) => Number(b.inModal) - Number(a.inModal) || b.scrollHeight - a.scrollHeight);
      const topScrollables = scrollableContainers.slice(0, 6);

      // 0c. Discover dedicated comments section (universal across forums, social media, news sites; works for 1+ comments)
      function discoverCommentsCandidate() {
        const scopeRoot = activeModalEl || document;
        const commentContainerSelectors = [
          '[class*="comments-container" i]',
          '[class*="comment-list" i]',
          '[class*="comments-list" i]',
          '[class*="comment-tree" i]',
          '[class*="comments-el" i]',
          '[class*="comment-area" i]',
          '[class*="comment-box" i]',
          '[class*="comment-wrap" i]',
          '[class*="comm_list" i]',
          '[class*="comm-list" i]',
          '[class*="reply-list" i]',
          '[class*="discussion" i]',
          'section[aria-label*="comment" i]',
          '[id*="comment" i]',
          '[id*="post_comm" i]',
          '[data-testid*="comment" i]',
        ];
        const containerCandidates = [];
        const cSeen = new Set();
        for (const sel of commentContainerSelectors) {
          let nodes = [];
          try { nodes = Array.from(scopeRoot.querySelectorAll(sel)); } catch {}
          for (const el of nodes) {
            if (cSeen.has(el) || !isVisible(el)) continue;
            cSeen.add(el);
            const r = el.getBoundingClientRect();
            if (r.width < 140 || r.height < 36) continue;
            const txt = (el.innerText || '').replace(/\\s+/g, ' ').trim();
            if (txt.length < 8) continue;
            containerCandidates.push({ el, txt });
          }
        }
        // Fallback: locate via visible heading/counter text like "共 5 条评论" / "全部评论" / "Comments" / "Replies"
        if (containerCandidates.length === 0) {
          const allTextNodes = Array.from(scopeRoot.querySelectorAll('div, section, h2, h3, h4, span, p')).slice(0, 1200);
          for (const el of allTextNodes) {
            if (!isVisible(el)) continue;
            const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
            if (t.length < 2 || t.length > 40) continue;
            if (!/(?:共\\s*\\d+\\s*条评论|全部评论|热门评论|最新评论|\\d+\\s*条评论|\\d+\\s*comments?|comments\\s*\\(\\d+\\)|^comments$|^评论区?$)/i.test(t)) continue;
            let box = el.parentElement;
            for (let d = 0; d < 3 && box && box !== document.body; d++) {
              const boxTxt = (box.innerText || '').replace(/\\s+/g, ' ').trim();
              if (boxTxt.length > t.length + 12) {
                containerCandidates.push({ el: box, txt: boxTxt });
                break;
              }
              box = box.parentElement;
            }
            if (containerCandidates.length > 0) break;
          }
        }
        if (containerCandidates.length === 0) return undefined;

        // Prefer the tightest container that still contains the comment text
        let chosen = containerCandidates[0];
        for (const c of containerCandidates) {
          if (chosen.el.contains(c.el) && c.txt.length >= chosen.txt.length * 0.85) {
            chosen = c;
          } else if (!c.el.contains(chosen.el) && c.txt.length > chosen.txt.length) {
            chosen = c;
          }
        }

        const cEl = chosen.el;
        const containerSelector = buildUniqueSelector(cEl);

        // Find comment item selector inside container (semantic classes + table rows + repeated siblings fallback)
        const itemSelectorCandidates = [
          '.comtr',
          '[class*="comment-item" i]',
          '[class*="comment_item" i]',
          '[class*="commentitem" i]',
          '[class*="comment-card" i]',
          '[class*="reply-item" i]',
          '[class*="replyitem" i]',
          '[class*="feed-comment" i]',
          'li[class*="comment" i]',
          'li[class*="entry" i]',
          'article[class*="comment" i]',
          'tr[class*="comtr" i]',
        ];
        let itemSelector = '';
        let itemNodes = [];
        for (const isel of itemSelectorCandidates) {
          let found = [];
          try { found = Array.from(cEl.querySelectorAll(isel)).filter((n) => isVisible(n) && (n.innerText || '').trim().length >= 4); } catch {}
          // Remove outer wrappers that contain another matched node
          const leafFound = found.filter((n) => !found.some((other) => other !== n && n.contains(other)));
          if (leafFound.length > 0) {
            itemSelector = isel;
            itemNodes = leafFound;
            break;
          }
        }
        if (itemNodes.length === 0) {
          // Generic fallback: direct/nested repeated children inside container (works with arbitrary class names)
          const childBlocks = Array.from(cEl.querySelectorAll('tr, li, article, div')).filter(
            (n) => isVisible(n) && (n.innerText || '').trim().length >= 8 && n.getBoundingClientRect().height >= 24 && n.getBoundingClientRect().height <= 600
          );
          const bySel = new Map();
          for (const n of childBlocks.slice(0, 180)) {
            const cls = stableClasses(n);
            const tag = n.tagName.toLowerCase();
            let s = '';
            if (cls.length > 0) {
              s = tag + '.' + cls.slice(0, 2).map(cssEscape).join('.');
            } else if ((tag === 'li' || tag === 'tr' || tag === 'article') && n.parentElement) {
              const pSel = buildUniqueSelector(n.parentElement);
              if (pSel) s = pSel + ' > ' + tag;
            }
            if (!s) continue;
            if (!bySel.has(s)) bySel.set(s, []);
            bySel.get(s).push(n);
          }
          let bestS = '';
          let bestArr = [];
          for (const [s, arr] of bySel.entries()) {
            const leaf = arr.filter((n) => !arr.some((o) => o !== n && n.contains(o)));
            if (leaf.length > bestArr.length) {
              bestS = s;
              bestArr = leaf;
            }
          }
          if (bestArr.length > 0) {
            itemSelector = bestS;
            itemNodes = bestArr;
          }
        }

        // Find total label like "共 5 条评论"
        let totalLabel = undefined;
        const totalMatch = chosen.txt.match(/(?:共\\s*\\d+\\s*条评论|\\d+\\s*条评论|\\d+\\s*comments?)/i);
        if (totalMatch) totalLabel = totalMatch[0].trim();

        // Find nearest scrollable ancestor (e.g. .note-scroller)
        let scrollContainerSelector = undefined;
        let anc = cEl;
        while (anc && anc !== document.body && anc !== document.documentElement) {
          const st = window.getComputedStyle(anc);
          if (/(auto|scroll)/.test(st.overflowY || '') && anc.scrollHeight > anc.clientHeight + 16) {
            scrollContainerSelector = buildUniqueSelector(anc);
            break;
          }
          anc = anc.parentElement;
        }

        // Find reply-expand buttons inside comment section (e.g. "展开 3 条回复")
        let expandRepliesSelector = undefined;
        let expandRepliesText = undefined;
        const replyBtns = Array.from(cEl.querySelectorAll('button, a, div, span')).filter((n) => {
          if (!isVisible(n) || n.children.length > 2) return false;
          const t = (n.innerText || '').replace(/\\s+/g, ' ').trim();
          return t.length >= 2 && t.length <= 28 && /(展开.*回复|查看更多.*回复|查看全部.*回复|更多评论|show\\s*more\\s*repl|view\\s*more\\s*repl)/i.test(t);
        });
        if (replyBtns.length > 0) {
          expandRepliesText = (replyBtns[0].innerText || '').replace(/\\s+/g, ' ').trim();
          const bCls = stableClasses(replyBtns[0]);
          expandRepliesSelector = bCls.length
            ? replyBtns[0].tagName.toLowerCase() + '.' + bCls.slice(0, 2).map(cssEscape).join('.')
            : buildUniqueSelector(replyBtns[0]);
        }

        return {
          containerSelector,
          itemSelector: itemSelector || containerSelector,
          count: itemNodes.length,
          totalLabel,
          scrollContainerSelector,
          expandRepliesSelector,
          expandRepliesText,
          sampleHtml: itemNodes.slice(0, 2).map((n) => simplifyHtml(n, 680)).join('\\n'),
          sampleText: chosen.txt.slice(0, 900),
        };
      }

      const commentsCandidate = discoverCommentsCandidate();

      // 1. Discover repeated candidate lists (prioritize active foreground modal nodes first!)
      const groupMap = new Map();
      const modalScanEls = activeModalEl
        ? Array.from(activeModalEl.querySelectorAll('tr, li, article, section, div')).slice(0, 1400)
        : [];
      const docScanEls = Array.from(document.querySelectorAll('tr, li, article, section, div')).slice(0, 2600);
      const seenScan = new Set();
      const allEls = [];
      for (const el of modalScanEls.concat(docScanEls)) {
        if (seenScan.has(el)) continue;
        seenScan.add(el);
        allEls.push(el);
        if (allEls.length >= 3600) break;
      }
      for (const el of allEls) {
        if (!el.parentElement) continue;
        if (el.closest('nav, header, footer, script, style, noscript')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 120 || rect.height < 18 || rect.height > 1600) continue;
        const text = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (text.length < 10) continue;

        const tag = el.tagName.toLowerCase();
        const classes = stableClasses(el);
        const parent = el.parentElement;
        const parentTag = parent.tagName.toLowerCase();
        const parentClasses = stableClasses(parent);
        const parentKey = isStableId(parent.id)
          ? '#' + cssEscape(parent.id)
          : parentTag + (parentClasses.length ? '.' + parentClasses.slice(0, 2).map(cssEscape).join('.') : '');

        let itemSelector = '';
        if (classes.length > 0) {
          itemSelector = tag + '.' + classes.slice(0, 2).map(cssEscape).join('.');
        } else if (parentKey && parentTag !== 'div' && parentTag !== 'body') {
          itemSelector = parentKey + ' > ' + tag;
        } else if (parentClasses.length > 0 || isStableId(parent.id)) {
          itemSelector = parentKey + ' > ' + tag;
        } else {
          continue;
        }

        if (!groupMap.has(itemSelector)) {
          groupMap.set(itemSelector, []);
        }
        groupMap.get(itemSelector).push(el);
      }

      const candidateLists = [];
      for (const [selector, els] of groupMap.entries()) {
        const isInModalOrComment =
          /comment|reply/i.test(selector) ||
          Boolean(activeModalEl && els.some((e) => activeModalEl.contains(e)));
        const minGroupCount = isInModalOrComment ? 2 : 3;
        if (els.length < minGroupCount) continue;
        let realNodes;
        try {
          realNodes = Array.from(document.querySelectorAll(selector));
        } catch {
          continue;
        }
        if (realNodes.length < minGroupCount || realNodes.length > 250) continue;

        // Sample evenly across matched nodes instead of only slice(0,5) so sparse table spacers/headers don't skew scoring
        const sampleCount = Math.min(realNodes.length, 10);
        const step = Math.max(1, Math.floor(realNodes.length / sampleCount));
        const sampleNodes = [];
        for (let idx = 0; idx < realNodes.length && sampleNodes.length < sampleCount; idx += step) {
          sampleNodes.push(realNodes[idx]);
        }

        // Skip navigation/header/footer groups (e.g. top nav bars, language switchers, footer links)
        const chromeNavHits = sampleNodes.filter((n) =>
          Boolean(n.closest('header, nav, footer, [role="navigation"], [role="banner"], [role="contentinfo"]'))
        ).length;
        if (!isInModalOrComment && chromeNavHits >= Math.ceil(sampleNodes.length * 0.6)) {
          continue;
        }

        const textLens = sampleNodes.map((n) => ((n.innerText || '').replace(/\\s+/g, ' ').trim().length));
        const nonEmptyCount = textLens.filter((l) => l >= 12).length;
        const nonEmptyRatio = nonEmptyCount / Math.max(1, sampleNodes.length);
        const avgTextLen = textLens.reduce((a, b) => a + b, 0) / Math.max(1, sampleNodes.length);
        if (avgTextLen < 12 || nonEmptyRatio < 0.45) continue;

        const avgLinksPerItem =
          sampleNodes.reduce((acc, n) => acc + n.querySelectorAll('a[href]').length, 0) /
          Math.max(1, sampleNodes.length);
        const hasLinks = sampleNodes.some((n) => n.querySelector('a[href]'));
        const hasHeading = sampleNodes.some((n) => n.querySelector('h1,h2,h3,h4'));
        const hasRichInner = sampleNodes.some((n) => n.querySelector('h1,h2,h3,h4,p,span,img,td'));
        const avgArea =
          sampleNodes.reduce((acc, n) => {
            const r = n.getBoundingClientRect();
            return acc + Math.min(r.width * r.height, 400000);
          }, 0) / Math.max(1, sampleNodes.length);

        // Penalize mega-layout section wrappers (e.g. whole columns/blocks containing 10+ links or >900 chars each)
        const isMegaWrapper = avgTextLen > 900 || avgLinksPerItem > 8;
        // Penalize pure short-label nav/menu strips (e.g. language switcher "Русский | English")
        const isShortLinkStrip = !hasHeading && avgTextLen < 24 && avgLinksPerItem >= 1;
        // Penalize carousels/banners/raw generic table rows relative to real semantic feed items
        const isCarousel = /(?:swiper|carousel|marquee|slider|banner|ticker)/i.test(selector);
        const isRawTableTr = /(?:^|\\s|>)tr$/i.test(selector) && !/\\./.test(selector.split('>').pop() || '');
        const isSemanticItem = /(?:item|card|post|article|news|story|athing|entry|result|topic|feed|list|grid)/i.test(selector);

        let score =
          Math.min(realNodes.length, 40) * 3 * nonEmptyRatio +
          Math.min(avgTextLen, 260) * 0.42 +
          (hasLinks ? 18 : 0) +
          (hasHeading ? 26 : 0) +
          (hasRichInner ? 12 : 0) +
          (isSemanticItem ? 18 : 0) +
          (isInModalOrComment ? 45 : 0) +
          Math.min(avgArea / 4500, 32);

        if (isMegaWrapper) score -= 75;
        if (isShortLinkStrip) score -= 45;
        if (isCarousel) score -= 30;
        if (isRawTableTr && nonEmptyRatio < 0.85) score -= 65;

        const firstTwo = realNodes.filter((n) => ((n.innerText || '').trim().length >= 8)).slice(0, 2);
        const previewNodes = firstTwo.length > 0 ? firstTwo : realNodes.slice(0, 2);
        candidateLists.push({
          score,
          itemSelector: selector,
          count: realNodes.length,
          sampleHtml: previewNodes.map((n) => simplifyHtml(n, 780)).join('\\n'),
          sampleText: previewNodes
            .map((n) => (n.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 240))
            .join(' | '),
        });
      }

      candidateLists.sort((a, b) => b.score - a.score);
      const topLists = candidateLists.slice(0, 8).map(({ score: _s, ...rest }) => rest);

      // 2. Discover pagination candidates
      const nextPattern = /(下一页|下页|加载更多|查看更多|展开更多|更多结果|next\\s*page|^next$|^more$|load\\s*more|show\\s*more|older\\s*posts|^»$|^›$|^>$)/i;
      const nextAttrPattern = /(next|morelink|load-?more|pagination[-_]?next|pager[-_]?next)/i;
      const pagSeen = new Set();
      const paginationCandidates = [];
      const clickables = Array.from(document.querySelectorAll('a, button, [role="button"], input[type="button"], input[type="submit"]')).slice(0, 1200);
      for (const el of clickables) {
        if (!isVisible(el)) continue;
        const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('value') || '').replace(/\\s+/g, ' ').trim();
        const rel = (el.getAttribute('rel') || '').toLowerCase();
        const cls = typeof el.className === 'string' ? el.className : '';
        const id = el.id || '';
        const parentCls = el.parentElement && typeof el.parentElement.className === 'string' ? el.parentElement.className : '';

        const matchedText = text.length > 0 && text.length <= 28 && nextPattern.test(text);
        const matchedAttr = rel === 'next' || nextAttrPattern.test(cls) || nextAttrPattern.test(id) || nextAttrPattern.test(parentCls);
        if (!matchedText && !matchedAttr) continue;
        if (/prev|previous|上一页|上页|back|返回/i.test(text + ' ' + cls)) continue;

        const selector = buildUniqueSelector(el);
        if (!selector || pagSeen.has(selector)) continue;
        pagSeen.add(selector);
        const href = el.tagName.toLowerCase() === 'a' ? (el.getAttribute('href') || undefined) : undefined;
        paginationCandidates.push({
          selector,
          text: text || rel || 'Next',
          href,
        });
        if (paginationCandidates.length >= 8) break;
      }

      // 3. Discover main article candidate
      let articleCandidate = undefined;
      const articleSelectors = [
        '[itemprop="articleBody"]',
        '[class*="article-body"]',
        '[class*="article-content"]',
        '[class*="story-body"]',
        'main article',
        'article',
        '.markdown-body',
        '.post-content',
        '.entry-content',
        '.rich_media_content',
        '[role="main"]',
        'main',
        '#content',
        '.content',
      ];
      let bestArticleEl = null;
      let bestArticleScore = 0;
      let bestArticleLen = 0;
      for (let i = 0; i < articleSelectors.length; i++) {
        const sel = articleSelectors[i];
        let nodes = [];
        try { nodes = Array.from(document.querySelectorAll(sel)); } catch {}
        for (const node of nodes) {
          if (!isVisible(node)) continue;
          const pNodes = Array.from(node.querySelectorAll('p, h2, h3, blockquote, li, pre'));
          const pText = pNodes.map((p) => (p.innerText || '').trim()).join(' ');
          const rawLen = Math.max(pText.length, (node.innerText || '').trim().length);
          if (rawLen < 120) continue;
          const linkLen = Array.from(node.querySelectorAll('a'))
            .map((a) => (a.innerText || '').trim().length)
            .reduce((a, b) => a + b, 0);
          const linkRatio = linkLen / Math.max(1, rawLen);
          const priorityBonus = i < 4 ? 1.6 : i < 10 ? 1.2 : 1.0;
          const score = (pText.length * 1.4 + rawLen * 0.3) * Math.max(0.2, 1 - linkRatio) * priorityBonus;
          if (score > bestArticleScore) {
            bestArticleScore = score;
            bestArticleLen = rawLen;
            bestArticleEl = node;
          }
        }
      }
      if (!bestArticleEl) {
        const containers = Array.from(document.querySelectorAll('div, section')).slice(0, 800);
        for (const node of containers) {
          if (!isVisible(node) || node.closest('nav, header, footer, aside')) continue;
          const directPs = Array.from(node.querySelectorAll('p'));
          if (directPs.length < 2) continue;
          const pText = directPs.map((p) => (p.innerText || '').trim()).join(' ');
          if (pText.length < 180) continue;
          const linkLen = Array.from(node.querySelectorAll('a'))
            .map((a) => (a.innerText || '').trim().length)
            .reduce((a, b) => a + b, 0);
          const linkRatio = linkLen / Math.max(1, pText.length);
          if (linkRatio > 0.45) continue;
          const score = pText.length * (1 - linkRatio);
          if (score > bestArticleScore) {
            bestArticleScore = score;
            bestArticleLen = pText.length;
            bestArticleEl = node;
          }
        }
      }
      if (bestArticleEl) {
        const h1 = bestArticleEl.querySelector('h1') || document.querySelector('h1');
        articleCandidate = {
          containerSelector: buildUniqueSelector(bestArticleEl),
          titleSelector: h1 ? buildUniqueSelector(h1) : 'h1',
          textLength: bestArticleLen,
          sampleText: (bestArticleEl.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1200),
        };
      }

      // 4. Read-only obstacle signals (strictly for pausing to let human intervene)
      const passwordInputs = Array.from(document.querySelectorAll('input[type="password"]')).filter(isVisible);
      const hasPasswordInput = passwordInputs.length > 0;
      const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim();
      const visibleTextLength = bodyText.length;

      const suspiciousKeywords = [];
      const loginKeywords = ['请先登录', '扫码登录', '手机号登录', '密码登录', '登录查看', '登录后查看', 'Sign in to continue', 'Log in to continue', 'Login required'];
      const captchaKeywords = ['人机验证', '安全验证', '滑块验证', '行为验证', '完成验证', 'Verify you are human', 'Just a moment', 'Checking your browser', 'Are you a robot'];

      const overlayNodes = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, .login-modal, .captcha, #captcha')).filter(isVisible);
      const overlayText = overlayNodes.map((n) => (n.innerText || '')).join(' ');
      const checkScope = visibleTextLength < 600 ? bodyText : overlayText + ' ' + document.title;

      let hasLoginModalText = false;
      for (const kw of loginKeywords) {
        if (checkScope.toLowerCase().includes(kw.toLowerCase())) {
          hasLoginModalText = true;
          suspiciousKeywords.push(kw);
        }
      }

      const captchaEls = Array.from(
        document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], iframe[src*="captcha"], .g-recaptcha, .h-captcha, .cf-turnstile, #cf-challenge-running')
      );
      let hasCaptchaSignal = captchaEls.some((el) => {
        if (el.id === 'cf-challenge-running') return true;
        if (!isVisible(el)) return false;
        const r = el.getBoundingClientRect();
        const isSubstantialWidget = r.width >= 60 && r.height >= 36;
        const inBlockingOverlay = overlayNodes.some((ov) => ov.contains(el));
        // Ignore invisible background reCAPTCHA v3 badges / newsletter footer widgets on healthy content-rich pages
        return isSubstantialWidget && (visibleTextLength < 1500 || inBlockingOverlay);
      });
      const captchaTextScope =
        visibleTextLength < 1500
          ? (document.title + ' ' + bodyText.slice(0, 1500)).toLowerCase()
          : (document.title + ' ' + overlayText).toLowerCase();
      for (const kw of captchaKeywords) {
        if (captchaTextScope.includes(kw.toLowerCase())) {
          hasCaptchaSignal = true;
          suspiciousKeywords.push(kw);
        }
      }
      // Catch low-content WAF / Cloudflare localized interstitials (e.g. "请稍候…", "Please wait...")
      if (visibleTextLength < 400 && /(?:请稍候|please\\s+wait|attention\\s+required|access\\s+denied)/i.test(document.title || '')) {
        hasCaptchaSignal = true;
        suspiciousKeywords.push((document.title || '').trim());
      }

      const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute('content') || '';

      // Build modal-aware bodyTextSample so foreground modals & comments are NEVER truncated behind background feeds!
      let prioritizedBodySample = '';
      if (activeModalEl) {
        const modalFullText = (activeModalEl.innerText || '').replace(/\\s+/g, ' ').trim();
        prioritizedBodySample =
          '[当前前景弹窗/详情面板内容]: ' +
          modalFullText.slice(0, 3600) +
          '\\n\\n[页面其余内容]: ' +
          bodyText.slice(0, 1200);
      } else {
        prioritizedBodySample = bodyText.slice(0, 3800);
        if (commentsCandidate && commentsCandidate.sampleText && !prioritizedBodySample.includes(commentsCandidate.sampleText.slice(0, 40))) {
          prioritizedBodySample += '\\n\\n[页面评论区内容]: ' + commentsCandidate.sampleText.slice(0, 900);
        }
      }

      return {
        url: window.location.href,
        title: document.title || '',
        metaDescription: metaDesc.slice(0, 400),
        bodyTextSample: prioritizedBodySample.slice(0, 4800),
        candidateLists: topLists,
        paginationCandidates,
        articleCandidate,
        activeModal,
        commentsCandidate,
        scrollableContainers: topScrollables,
        obstacleSignals: {
          hasPasswordInput,
          hasLoginModalText,
          hasCaptchaSignal,
          suspiciousKeywords: Array.from(new Set(suspiciousKeywords)),
          visibleTextLength,
        },
      };
    })()`;

    const snapshot = (await wc.executeJavaScript(script, true)) as PageInspectionSnapshot;
    return snapshot;
  }

  /**
   * Zero-token declarative plugin extractor.
   * Strictly uses DOM query APIs (querySelector/querySelectorAll/textContent/getAttribute) — NEVER eval!
   */
  async executePluginExtract(extract: PluginExtractRule): Promise<PluginExtractResult> {

    const wc = this.getWebContents();
    const serializedRule = JSON.stringify(extract);

    const script = `((rule) => {
      const HIGHLIGHT_STYLE_ID = '__wh-highlight-style';
      const HIGHLIGHT_BADGE_ID = '__wh-highlight-badge';

      function clearPrevHighlights() {
        document.querySelectorAll('[data-wh-hl]').forEach((el) => el.removeAttribute('data-wh-hl'));
        document.getElementById(HIGHLIGHT_STYLE_ID)?.remove();
        document.getElementById(HIGHLIGHT_BADGE_ID)?.remove();
      }

      function applyHighlights(elements, badgeText) {
        clearPrevHighlights();
        if (!elements || elements.length === 0) return;
        const style = document.createElement('style');
        style.id = HIGHLIGHT_STYLE_ID;
        style.textContent = \`
          [data-wh-hl="1"] {
            outline: 2px dashed #0064FA !important;
            outline-offset: 2px !important;
            background-color: rgba(0, 100, 250, 0.08) !important;
          }
          #\${HIGHLIGHT_BADGE_ID} {
            position: fixed;
            right: 16px;
            bottom: 16px;
            z-index: 2147483646;
            background: rgba(255, 255, 255, 0.96);
            color: #0064FA;
            border: 1px solid rgba(0, 100, 250, 0.28);
            border-radius: 6px;
            padding: 6px 12px;
            font: 500 12px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
            box-shadow: 0 4px 14px rgba(0, 0, 0, 0.1);
            backdrop-filter: blur(8px);
            pointer-events: none;
          }
        \`;
        (document.head || document.documentElement).appendChild(style);
        for (const el of elements) {
          if (el instanceof Element) el.setAttribute('data-wh-hl', '1');
        }
        const badge = document.createElement('div');
        badge.id = HIGHLIGHT_BADGE_ID;
        badge.textContent = badgeText;
        (document.body || document.documentElement).appendChild(badge);
      }

      function applyTransform(value, transform) {
        const raw = String(value ?? '');
        if (!transform) return raw.trim();
        if (transform === 'trim') return raw.trim();
        if (transform === 'collapse_whitespace') return raw.replace(/\\s+/g, ' ').trim();
        if (transform === 'number') {
          const m = raw.match(/-?\\d+(?:,\\d{3})*(?:\\.\\d+)?/);
          return m ? m[0].replace(/,/g, '') : raw.trim();
        }
        if (transform === 'absolute_url') {
          const t = raw.trim();
          if (!t) return '';
          try {
            const resolved = new URL(t, window.location.href);
            if (/^\\/(?:url|redirect|out|link|goto)\\b/i.test(resolved.pathname)) {
              const inner =
                resolved.searchParams.get('q') ||
                resolved.searchParams.get('url') ||
                resolved.searchParams.get('target') ||
                resolved.searchParams.get('u');
              if (inner && /^https?:\\/\\//i.test(inner.trim())) {
                try {
                  return new URL(inner.trim()).href;
                } catch {}
              }
            }
            return resolved.href;
          } catch {
            return t;
          }
        }
        return raw.trim();
      }

      function readAttr(el, attr) {
        if (!el) return '';
        const mode = typeof attr === 'string' && attr.trim() ? attr.trim() : 'text';
        if (mode === 'text') {
          return (el.innerText || el.textContent || '');
        }
        if (mode === 'href') {
          return el.getAttribute('href') || (el.href || '');
        }
        if (mode === 'src') {
          return el.getAttribute('src') || el.getAttribute('data-src') || el.getAttribute('data-original') || (el.src || '');
        }
        if (mode === 'title') {
          return el.getAttribute('title') || '';
        }
        if (mode === 'alt') {
          return el.getAttribute('alt') || '';
        }
        return typeof el.getAttribute === 'function' ? (el.getAttribute(mode) || '') : '';
      }

      function nodeToMarkdown(node, listDepth = 0) {
        if (!node) return '';
        if (node.nodeType === 3) {
          return (node.nodeValue || '').replace(/[ \\t\\r\\n]+/g, ' ');
        }
        if (node.nodeType !== 1) return '';
        const tag = node.tagName.toLowerCase();
        if (['script', 'style', 'noscript', 'svg', 'iframe', 'template', 'button'].includes(tag)) {
          return '';
        }

        const childrenMd = () =>
          Array.from(node.childNodes)
            .map((child) => nodeToMarkdown(child, listDepth))
            .join('');

        if (/^h[1-6]$/.test(tag)) {
          const level = Number(tag.slice(1));
          const text = childrenMd().trim();
          return text ? '\\n\\n' + '#'.repeat(level) + ' ' + text + '\\n\\n' : '';
        }
        if (tag === 'br') return '  \\n';
        if (tag === 'hr') return '\\n\\n---\\n\\n';
        if (tag === 'p') {
          const text = childrenMd().trim();
          return text ? '\\n\\n' + text + '\\n\\n' : '';
        }
        if (tag === 'strong' || tag === 'b') {
          const text = childrenMd().trim();
          return text ? '**' + text + '**' : '';
        }
        if (tag === 'em' || tag === 'i') {
          const text = childrenMd().trim();
          return text ? '*' + text + '*' : '';
        }
        if (tag === 'code') {
          if (node.parentElement && node.parentElement.tagName.toLowerCase() === 'pre') {
            return node.textContent || '';
          }
          const text = (node.textContent || '').trim();
          return text ? '\`' + text.replace(/\`/g, '\\\\\`') + '\`' : '';
        }
        if (tag === 'pre') {
          const codeText = (node.textContent || '').replace(/^\\n+|\\n+$/g, '');
          return codeText ? '\\n\\n\`\`\`\\n' + codeText + '\\n\`\`\`\\n\\n' : '';
        }
        if (tag === 'blockquote') {
          const text = childrenMd().trim();
          if (!text) return '';
          return '\\n\\n' + text.split('\\n').map((l) => '> ' + l).join('\\n') + '\\n\\n';
        }
        if (tag === 'a') {
          const text = childrenMd().trim();
          const rawHref = node.getAttribute('href') || '';
          if (!rawHref || rawHref.startsWith('javascript:')) return text;
          let absHref = rawHref;
          try { absHref = new URL(rawHref, window.location.href).href; } catch {}
          return text ? '[' + text + '](' + absHref + ')' : absHref;
        }
        if (tag === 'img') {
          const rawSrc = node.getAttribute('src') || node.getAttribute('data-src') || '';
          if (!rawSrc) return '';
          let absSrc = rawSrc;
          try { absSrc = new URL(rawSrc, window.location.href).href; } catch {}
          const alt = (node.getAttribute('alt') || '图片').replace(/[\\[\\]]/g, '');
          return '\\n\\n![' + alt + '](' + absSrc + ')\\n\\n';
        }
        if (tag === 'ul' || tag === 'ol') {
          const items = Array.from(node.children).filter((c) => c.tagName.toLowerCase() === 'li');
          const lines = items.map((li, idx) => {
            const prefix = tag === 'ol' ? (idx + 1) + '. ' : '- ';
            const indent = '  '.repeat(listDepth);
            const content = Array.from(li.childNodes)
              .map((c) => nodeToMarkdown(c, listDepth + 1))
              .join('')
              .replace(/\\n{2,}/g, '\\n')
              .trim();
            return content ? indent + prefix + content : '';
          }).filter(Boolean);
          return lines.length ? '\\n\\n' + lines.join('\\n') + '\\n\\n' : '';
        }
        if (tag === 'table') {
          const rows = Array.from(node.querySelectorAll('tr'));
          if (rows.length === 0) return '';
          const matrix = rows.map((tr) =>
            Array.from(tr.querySelectorAll('th, td')).map((cell) =>
              (cell.innerText || cell.textContent || '').replace(/\\s+/g, ' ').replace(/\\|/g, '\\\\|').trim()
            )
          ).filter((r) => r.length > 0);
          if (matrix.length === 0) return '';
          const colCount = Math.max(...matrix.map((r) => r.length));
          const pad = (r) => Array.from({ length: colCount }, (_, i) => r[i] || '');
          const header = '| ' + pad(matrix[0]).join(' | ') + ' |';
          const sep = '| ' + Array.from({ length: colCount }, () => '---').join(' | ') + ' |';
          const body = matrix.slice(1).map((r) => '| ' + pad(r).join(' | ') + ' |');
          return '\\n\\n' + [header, sep, ...body].join('\\n') + '\\n\\n';
        }
        if (['div', 'section', 'article', 'main', 'figure', 'figcaption'].includes(tag)) {
          const text = childrenMd().trim();
          return text ? '\\n' + text + '\\n' : '';
        }
        return childrenMd();
      }

      if (rule.pageType === 'article') {
        const safeQuery = (sel) => {
          if (!sel || !sel.trim()) return null;
          try { return document.querySelector(sel); } catch { return null; }
        };
        const titleEl = safeQuery(rule.titleSelector) || document.querySelector('h1');
        const authorEl = safeQuery(rule.authorSelector);
        const dateEl = safeQuery(rule.dateSelector);
        const contentEl =
          safeQuery(rule.contentSelector) ||
          document.querySelector('article') ||
          document.querySelector('main') ||
          document.body;

        if (contentEl) {
          applyHighlights([contentEl], '已高亮提取正文容器');
        }

        const title = (titleEl?.innerText || titleEl?.textContent || document.title || '').replace(/\\s+/g, ' ').trim();
        const author = authorEl ? (authorEl.innerText || authorEl.textContent || '').replace(/\\s+/g, ' ').trim() : undefined;
        const publishedAt = dateEl ? (dateEl.innerText || dateEl.textContent || '').replace(/\\s+/g, ' ').trim() : undefined;

        let markdown = '';
        let plainSummary = '';
        if (contentEl) {
          const clone = contentEl.cloneNode(true);
          const defaultRemovals = ['script', 'style', 'noscript', 'iframe', 'svg', 'template'];
          const allRemovals = defaultRemovals.concat(Array.isArray(rule.removeSelectors) ? rule.removeSelectors : []);
          for (const remSel of allRemovals) {
            if (!remSel || typeof remSel !== 'string') continue;
            try { clone.querySelectorAll(remSel).forEach((n) => n.remove()); } catch {}
          }
          markdown = nodeToMarkdown(clone)
            .replace(/[ \\t]+\\n/g, '\\n')
            .replace(/\\n{3,}/g, '\\n\\n')
            .trim();
          plainSummary = (clone.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 180);
        }

        const columns = [
          { key: 'title', label: '标题' },
          { key: 'author', label: '作者' },
          { key: 'publishedAt', label: '发布时间' },
          { key: 'url', label: '链接' },
          { key: 'summary', label: '摘要' },
        ];
        const rows = markdown
          ? [{
              title,
              author: author || '',
              publishedAt: publishedAt || '',
              url: window.location.href,
              summary: plainSummary,
            }]
          : [];

        return {
          pageType: 'article',
          columns,
          rows,
          article: {
            title,
            url: window.location.href,
            author,
            publishedAt,
            summary: plainSummary,
            markdown,
          },
          matchedCount: markdown ? 1 : 0,
        };
      }

      // List mode
      const fields = Array.isArray(rule.fields) ? rule.fields : [];
      const columns = fields.map((f) => ({ key: f.key, label: f.label || f.key }));
      if (!rule.itemSelector || !rule.itemSelector.trim()) {
        return { pageType: 'list', columns, rows: [], matchedCount: 0 };
      }

      let items = [];
      try {
        items = Array.from(document.querySelectorAll(rule.itemSelector));
      } catch {
        return { pageType: 'list', columns, rows: [], matchedCount: 0 };
      }

      applyHighlights(items, '已高亮提取 ' + items.length + ' 项');

      function splitTopLevelSelectors(sel) {
        const parts = [];
        let cur = '';
        let paren = 0;
        let bracket = 0;
        let quote = null;
        for (let i = 0; i < sel.length; i++) {
          const ch = sel[i];
          if (quote) {
            cur += ch;
            if (ch === quote && sel[i - 1] !== '\\\\') quote = null;
            continue;
          }
          if (ch === '"' || ch === "'") { quote = ch; cur += ch; }
          else if (ch === '(') { paren++; cur += ch; }
          else if (ch === ')') { paren = Math.max(0, paren - 1); cur += ch; }
          else if (ch === '[') { bracket++; cur += ch; }
          else if (ch === ']') { bracket = Math.max(0, bracket - 1); cur += ch; }
          else if (ch === ',' && paren === 0 && bracket === 0) {
            if (cur.trim()) parts.push(cur.trim());
            cur = '';
          } else {
            cur += ch;
          }
        }
        if (cur.trim()) parts.push(cur.trim());
        return parts.length > 0 ? parts : [sel];
      }

      function queryBestFieldElement(scope, sel, attr, regexStr) {
        if (!scope || !sel) return null;
        const mode = typeof attr === 'string' && attr.trim() ? attr.trim() : 'text';
        let fieldRe = null;
        if (regexStr && typeof regexStr === 'string' && regexStr.trim()) {
          try { fieldRe = new RegExp(regexStr.trim(), 'i'); } catch { fieldRe = null; }
        }
        const parts = splitTopLevelSelectors(sel);
        let firstMatched = null;
        let firstNonEmpty = null;
        for (const rawPart of parts) {
          const wantLast = /:last$/i.test(rawPart);
          const part = wantLast ? rawPart.replace(/:last$/i, '').trim() : rawPart;
          if (!part) continue;
          let matches = [];
          try { matches = Array.from(scope.querySelectorAll(part)); } catch { continue; }
          if (matches.length === 0) continue;
          if (wantLast) matches = matches.slice().reverse();
          if (!firstMatched) firstMatched = matches[0];
          const limit = Math.min(matches.length, 20);
          for (let i = 0; i < limit; i++) {
            const cand = matches[i];
            const val = readAttr(cand, mode).trim();
            if (!val) continue;
            if (mode === 'href' && (/^javascript:/i.test(val) || val === '#')) continue;
            if (!firstNonEmpty) firstNonEmpty = cand;
            if (fieldRe) {
              if (fieldRe.test(val)) return cand;
            } else {
              return cand;
            }
          }
        }
        return firstNonEmpty || firstMatched;
      }

      const rows = [];
      for (const item of items) {
        const row = {};
        let hasValue = false;
        for (const field of fields) {
          let target = null;
          const sel = (field.selector || '').trim();
          if (!sel || sel === ':self') {
            target = item;
          } else if (sel.startsWith('+')) {
            const sib = item.nextElementSibling;
            if (sib) {
              let sub = sel.slice(1).trim();
              const sibTag = sib.tagName.toLowerCase();
              if (sub.toLowerCase().startsWith(sibTag + ' ')) {
                sub = sub.slice(sibTag.length).trim();
              } else if (sub.toLowerCase() === sibTag || sub === ':self') {
                sub = '';
              }
              if (!sub) {
                target = sib;
              } else {
                target = queryBestFieldElement(sib, sub, field.attr, field.regex);
              }
            }
          } else {
            target = queryBestFieldElement(item, sel, field.attr, field.regex);
          }
          const rawVal = readAttr(target, field.attr);
          const cleanVal = applyTransform(rawVal, field.transform);
          row[field.key] = cleanVal;
          if (cleanVal) hasValue = true;
        }
        if (hasValue) {
          rows.push(row);
        }
      }

      return {
        pageType: 'list',
        columns,
        rows,
        matchedCount: items.length,
      };
    })(${serializedRule})`;

    return (await wc.executeJavaScript(script, true)) as PluginExtractResult;
  }

  /**
   * High-robustness detail article extractor (zero-token local DOM extraction + preActions expand + summary extraction + smart readability fallback).
   * Strictly uses DOM query APIs — NEVER eval!
   */
  async extractDetailArticle(
    rule?: PluginDetailRule['extract'],
    options?: {
      preActions?: PluginPreAction[];
      wantSummary?: boolean;
      wantComments?: boolean;
    }
  ): Promise<DetailExtractResult> {
    const wantComments = Boolean(options?.wantComments || rule?.comments?.enabled);

    if (options?.preActions && options.preActions.length > 0) {
      await this.runPreActions(options.preActions).catch(() => {});
      await sleep(550);
    }

    const wc = this.getWebContents();

    // If comments are requested, universally wake up bottom/lazy comment loaders, scroll comment container, and expand nested replies!
    let autoDetectedScrollSelector: string | undefined = rule?.comments?.scrollContainerSelector;
    if (wantComments) {
      const commentCfg = rule?.comments || { enabled: true };
      const scrollTimes =
        typeof commentCfg.scrollTimes === 'number' && commentCfg.scrollTimes >= 0
          ? Math.min(6, Math.floor(commentCfg.scrollTimes))
          : 2;

      // Step A: Find any comment section anchor (even far below the fold, e.g. #post_comm / [id*="comment"]) and scroll it into view to trigger AJAX lazy loaders (e.g. loadComm() / IntersectionObserver)!
      const anchorSelJson = JSON.stringify(commentCfg.containerSelector || '');
      const anchorScrolled = (await wc
        .executeJavaScript(
          `(() => {
            const explicitSel = ${anchorSelJson};
            function queryAllDeep(root, sel) {
              const out = [];
              const walk = (r, depth) => {
                if (!r || depth > 4) return;
                try { out.push(...Array.from(r.querySelectorAll(sel))); } catch {}
                try {
                  const all = r.querySelectorAll('*');
                  for (let i = 0; i < all.length && i < 2000; i++) {
                    if (all[i].shadowRoot) walk(all[i].shadowRoot, depth + 1);
                  }
                } catch {}
              };
              walk(root, 0);
              return out;
            }
            const sels = explicitSel
              ? [explicitSel]
              : [
                  '[id*="post_comm" i]',
                  '[id*="comment" i]',
                  '[class*="comments-container" i]',
                  '[class*="comment-list" i]',
                  '[class*="comment-tree" i]',
                  '[class*="comment-area" i]',
                  '[class*="comment-box" i]',
                  '[class*="comm_list" i]',
                  '[class*="reply-list" i]',
                  '[class*="discussion" i]',
                  'iframe[id*="comm" i], iframe[src*="comment" i], iframe[src*="disqus" i], iframe[src*="giscus" i]',
                ];
            let anchor = null;
            for (const s of sels) {
              const nodes = queryAllDeep(document, s);
              const found = nodes.find((n) => {
                const st = getComputedStyle(n);
                return st && st.display !== 'none' && st.visibility !== 'hidden';
              });
              if (found) { anchor = found; break; }
            }
            let hasFixedModal = false;
            document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"], body > div, #app > div, #root > div').forEach((el) => {
              const st = getComputedStyle(el);
              const z = parseInt(st.zIndex || '0', 10) || 0;
              const r = el.getBoundingClientRect();
              if ((st.position === 'fixed' && z >= 10 && r.height >= window.innerHeight * 0.35 && r.width >= 320) || el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true') {
                if ((el.innerText || '').trim().length >= 40) hasFixedModal = true;
              }
            });
            if (anchor) {
              try { anchor.scrollIntoView({ behavior: 'auto', block: 'center' }); } catch {}
              try { window.dispatchEvent(new Event('scroll')); } catch {}
              return { found: true, hasFixedModal };
            }
            return { found: false, hasFixedModal };
          })()`,
          true
        )
        .catch(() => ({ found: false, hasFixedModal: false }))) as {
        found: boolean;
        hasFixedModal: boolean;
      };

      if (anchorScrolled.found) {
        // Wait for scroll-threshold / IntersectionObserver AJAX comments (like IT之家 loadComm / Disqus) to hydrate
        await sleep(1150);
      } else if (!anchorScrolled.hasFixedModal) {
        // Non-modal article page without visible comment anchor yet: scroll smoothly to bottom to trigger lazy comments
        await this.scrollPage('down', 3, undefined, true).catch(() => null);
        await sleep(950);
      }

      if (scrollTimes > 0) {
        const scrollRes = await this.scrollPage(
          'down',
          scrollTimes,
          commentCfg.scrollContainerSelector
        ).catch(() => null);
        if (scrollRes?.scrolledTarget && scrollRes.scrolledTarget !== 'window') {
          autoDetectedScrollSelector = autoDetectedScrollSelector || scrollRes.scrolledTarget;
        }
      }

      // Click up to 5 visible reply-expand buttons inside the comment area (e.g. "展开 3 条回复" / "查看更多评论")
      const expandSelJson = JSON.stringify(commentCfg.expandRepliesSelector || '');
      const expandTextJson = JSON.stringify(commentCfg.expandRepliesText || '');
      const containerSelJson = JSON.stringify(commentCfg.containerSelector || '');
      for (let clickRound = 0; clickRound < 5; clickRound++) {
        const clicked = Boolean(
          await wc
            .executeJavaScript(
              `(() => {
                const expSel = ${expandSelJson};
                const expTxt = ${expandTextJson}.toLowerCase();
                const contSel = ${containerSelJson};
                function queryAllDeep(root, sel) {
                  const out = [];
                  const walk = (r, d) => {
                    if (!r || d > 4) return;
                    try { out.push(...Array.from(r.querySelectorAll(sel))); } catch {}
                    try {
                      const all = r.querySelectorAll('*');
                      for (let i = 0; i < all.length && i < 2000; i++) {
                        if (all[i].shadowRoot) walk(all[i].shadowRoot, d + 1);
                      }
                    } catch {}
                  };
                  walk(root, 0);
                  return out;
                }
                const scope =
                  (contSel && queryAllDeep(document, contSel)[0]) ||
                  queryAllDeep(document, '[class*="comments-container" i], [class*="comment-list" i], [class*="comment-tree" i], [class*="comm_list" i], [id*="post_comm" i], [id*="comment" i], [role="dialog"]')[0] ||
                  document;
                const isVis = (el) => {
                  if (!el || !(el instanceof Element)) return false;
                  const st = getComputedStyle(el);
                  if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                };
                const DEFAULT_REPLY_RE = /(展开\\s*\\d*\\s*条?回复|查看更多\\s*\\d*\\s*条?回复|查看全部\\s*\\d*\\s*条?回复|展开更多评论|加载更多评论|show\\s*more\\s*repl|view\\s*more\\s*repl)/i;
                let candidates = [];
                if (expSel) {
                  candidates = queryAllDeep(scope, expSel).filter(isVis);
                }
                if (candidates.length === 0) {
                  candidates = queryAllDeep(scope, 'button, a, div, span').filter((el) => {
                    if (!isVis(el) || el.children.length > 2) return false;
                    const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
                    if (t.length < 2 || t.length > 32) return false;
                    if (expTxt && t.toLowerCase().includes(expTxt)) return true;
                    return DEFAULT_REPLY_RE.test(t);
                  });
                }
                const target = candidates.find((el) => !el.getAttribute('data-wh-reply-clicked'));
                if (!target) return false;
                target.setAttribute('data-wh-reply-clicked', '1');
                try { target.scrollIntoView({ behavior: 'auto', block: 'center' }); } catch {}
                target.click();
                return true;
              })()`,
              true
            )
            .catch(() => false)
        );
        if (!clicked) break;
        await sleep(450);
      }
    }

    const serializedRule = JSON.stringify({
      ...(rule || {}),
      wantSummary: Boolean(options?.wantSummary || rule?.summarySelector),
      wantComments,
      comments: wantComments
        ? {
            enabled: true,
            ...(rule?.comments || {}),
            ...(autoDetectedScrollSelector
              ? { scrollContainerSelector: autoDetectedScrollSelector }
              : {}),
          }
        : rule?.comments,
    });

    const script = `((rule) => {
      const HIGHLIGHT_STYLE_ID = '__wh-highlight-style';
      const HIGHLIGHT_BADGE_ID = '__wh-highlight-badge';
      const IGNORE_CLASS_RE = /^(active|selected|current|hover|focus|open|opened|closed|show|shown|hide|hidden|visible|disabled|loading|loaded|first|last|odd|even|clearfix|ng-|v-|__wh|js-|is-|has-)/i;
      const HASH_CLASS_RE = /(^css-[a-z0-9]{4,}$|^sc-[a-z0-9]{5,}$|^_[a-z0-9]{6,}$|[0-9a-f]{7,}|\\[|\\]|\\/|:)/i;

      const DEFAULT_NOISE_SELECTORS = [
        'script',
        'style',
        'noscript',
        'iframe',
        'svg',
        'template',
        'header',
        'nav',
        'footer',
        'aside',
        '[role="banner"]',
        '[role="navigation"]',
        '[class*="navbar" i]',
        '[class*="topbar" i]',
        '[class*="site-header" i]',
        '[class*="page-header" i]',
        '[class*="index_header" i]',
        '[class*="headerWrap" i]',
        '[class*="header-wrap" i]',
        '.ad',
        '.advertisement',
        '[class*="related"]',
        '[class*="recommend"]',
        '[class*="share"]',
        '[class*="social"]',
        '[class*="newsletter"]',
        '[class*="comment"]',
        'a[href*="facebook.com/sharer"]',
        'a[href*="twitter.com/intent"]',
        'a[href*="t.me/share"]',
        'a[href*="whatsapp.com/send"]',
        'a[href^="mailto:"]',
        '[role="complementary"]',
        '[aria-hidden="true"]',
      ];

      function cssEscape(str) {
        if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
          return CSS.escape(str);
        }
        return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
      }

      function isVisible(el) {
        if (!el || !(el instanceof Element)) return false;
        const style = window.getComputedStyle(el);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      function stableClasses(el) {
        if (!el || !el.classList) return [];
        const out = [];
        for (const cls of Array.from(el.classList)) {
          if (!cls || cls.length > 36) continue;
          if (IGNORE_CLASS_RE.test(cls)) continue;
          if (HASH_CLASS_RE.test(cls)) continue;
          if (/^[a-z]{1,2}-[0-9]+$/.test(cls)) continue;
          out.push(cls);
        }
        return out.slice(0, 2);
      }

      function isStableId(id) {
        if (!id || id.length > 40) return false;
        if (/[0-9]{5,}/.test(id)) return false;
        if (/^(ember|react|vue|radix|mui|headlessui|rc-)/i.test(id)) return false;
        return /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(id);
      }

      function buildSelector(el) {
        if (!el || !(el instanceof Element)) return undefined;
        const tag = el.tagName.toLowerCase();
        if (tag === 'body' || tag === 'html') return undefined;
        if (isStableId(el.id)) {
          const sel = '#' + cssEscape(el.id);
          try { if (document.querySelectorAll(sel).length === 1) return sel; } catch {}
        }
        if (el.getAttribute('itemprop') === 'articleBody') {
          return '[itemprop="articleBody"]';
        }
        const classes = stableClasses(el);
        if (classes.length > 0) {
          const sel = tag + '.' + classes.map(cssEscape).join('.');
          try { if (document.querySelectorAll(sel).length === 1) return sel; } catch {}
        }
        if (tag === 'article' || tag === 'main') {
          try { if (document.querySelectorAll(tag).length === 1) return tag; } catch {}
        }
        const parts = [];
        let cur = el;
        let depth = 0;
        while (cur && cur.nodeType === 1 && depth < 4) {
          const cTag = cur.tagName.toLowerCase();
          if (cTag === 'body' || cTag === 'html') break;
          if (isStableId(cur.id)) {
            parts.unshift('#' + cssEscape(cur.id));
            const joined = parts.join(' > ');
            try { if (document.querySelectorAll(joined).length === 1) return joined; } catch {}
          }
          const cClasses = stableClasses(cur);
          parts.unshift(cTag + (cClasses.length ? '.' + cClasses.map(cssEscape).join('.') : ''));
          const candidate = parts.join(' > ');
          try { if (document.querySelectorAll(candidate).length === 1) return candidate; } catch {}
          cur = cur.parentElement;
          depth++;
        }
        return parts.join(' > ') || tag;
      }

      function clearPrevHighlights() {
        document.querySelectorAll('[data-wh-hl]').forEach((el) => el.removeAttribute('data-wh-hl'));
        document.getElementById(HIGHLIGHT_STYLE_ID)?.remove();
        document.getElementById(HIGHLIGHT_BADGE_ID)?.remove();
      }

      function applyHighlight(el, badgeText) {
        clearPrevHighlights();
        if (!el || !(el instanceof Element)) return;
        const style = document.createElement('style');
        style.id = HIGHLIGHT_STYLE_ID;
        style.textContent = \`
          [data-wh-hl="1"] {
            outline: 2px dashed #0064FA !important;
            outline-offset: 2px !important;
            background-color: rgba(0, 100, 250, 0.08) !important;
          }
          #\${HIGHLIGHT_BADGE_ID} {
            position: fixed;
            right: 16px;
            bottom: 16px;
            z-index: 2147483646;
            background: rgba(255, 255, 255, 0.96);
            color: #0064FA;
            border: 1px solid rgba(0, 100, 250, 0.28);
            border-radius: 6px;
            padding: 6px 12px;
            font: 500 12px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
            box-shadow: 0 4px 14px rgba(0, 0, 0, 0.1);
            backdrop-filter: blur(8px);
            pointer-events: none;
          }
        \`;
        (document.head || document.documentElement).appendChild(style);
        el.setAttribute('data-wh-hl', '1');
        const badge = document.createElement('div');
        badge.id = HIGHLIGHT_BADGE_ID;
        badge.textContent = badgeText;
        (document.body || document.documentElement).appendChild(badge);
      }

      function nodeToMarkdown(node, listDepth = 0) {
        if (!node) return '';
        if (node.nodeType === 3) {
          return (node.nodeValue || '').replace(/[ \\t\\r\\n]+/g, ' ');
        }
        if (node.nodeType !== 1) return '';
        const tag = node.tagName.toLowerCase();
        if (['script', 'style', 'noscript', 'svg', 'iframe', 'template', 'button', 'form', 'input', 'select'].includes(tag)) {
          return '';
        }

        const childrenMd = () =>
          Array.from(node.childNodes)
            .map((child) => nodeToMarkdown(child, listDepth))
            .join('');

        if (/^h[1-6]$/.test(tag)) {
          const level = Math.max(2, Number(tag.slice(1)));
          const text = childrenMd().trim();
          return text ? '\\n\\n' + '#'.repeat(level) + ' ' + text + '\\n\\n' : '';
        }
        if (tag === 'br') return '  \\n';
        if (tag === 'hr') return '\\n\\n---\\n\\n';
        if (tag === 'p') {
          const text = childrenMd().trim();
          return text ? '\\n\\n' + text + '\\n\\n' : '';
        }
        if (tag === 'strong' || tag === 'b') {
          const text = childrenMd().trim();
          return text ? '**' + text + '**' : '';
        }
        if (tag === 'em' || tag === 'i') {
          const text = childrenMd().trim();
          return text ? '*' + text + '*' : '';
        }
        if (tag === 'code') {
          if (node.parentElement && node.parentElement.tagName.toLowerCase() === 'pre') {
            return node.textContent || '';
          }
          const text = (node.textContent || '').trim();
          return text ? '\`' + text.replace(/\`/g, '\\\\\`') + '\`' : '';
        }
        if (tag === 'pre') {
          const codeText = (node.textContent || '').replace(/^\\n+|\\n+$/g, '');
          return codeText ? '\\n\\n\`\`\`\\n' + codeText + '\\n\`\`\`\\n\\n' : '';
        }
        if (tag === 'blockquote') {
          const text = childrenMd().trim();
          if (!text) return '';
          return '\\n\\n' + text.split('\\n').map((l) => '> ' + l).join('\\n') + '\\n\\n';
        }
        if (tag === 'a') {
          const text = childrenMd().trim();
          const rawHref = node.getAttribute('href') || '';
          if (!rawHref || rawHref.startsWith('javascript:')) return text;
          let absHref = rawHref;
          try { absHref = new URL(rawHref, window.location.href).href; } catch {}
          return text ? '[' + text + '](' + absHref + ')' : '';
        }
        if (tag === 'img') {
          const rawSrc = node.getAttribute('src') || node.getAttribute('data-src') || '';
          if (!rawSrc || rawSrc.startsWith('data:')) return '';
          let absSrc = rawSrc;
          try { absSrc = new URL(rawSrc, window.location.href).href; } catch {}
          const alt = (node.getAttribute('alt') || '配图').replace(/[\\[\\]]/g, '').trim();
          return '\\n\\n![' + (alt || '配图') + '](' + absSrc + ')\\n\\n';
        }
        if (tag === 'ul' || tag === 'ol') {
          const items = Array.from(node.children).filter((c) => c.tagName.toLowerCase() === 'li');
          const lines = items.map((li, idx) => {
            const prefix = tag === 'ol' ? (idx + 1) + '. ' : '- ';
            const indent = '  '.repeat(listDepth);
            const content = Array.from(li.childNodes)
              .map((c) => nodeToMarkdown(c, listDepth + 1))
              .join('')
              .replace(/\\n{2,}/g, '\\n')
              .trim();
            return content ? indent + prefix + content : '';
          }).filter(Boolean);
          return lines.length ? '\\n\\n' + lines.join('\\n') + '\\n\\n' : '';
        }
        if (tag === 'table') {
          const rows = Array.from(node.querySelectorAll('tr'));
          if (rows.length === 0) return '';
          const matrix = rows.map((tr) =>
            Array.from(tr.querySelectorAll('th, td')).map((cell) =>
              (cell.innerText || cell.textContent || '').replace(/\\s+/g, ' ').replace(/\\|/g, '\\\\|').trim()
            )
          ).filter((r) => r.length > 0);
          if (matrix.length === 0) return '';
          const colCount = Math.max(...matrix.map((r) => r.length));
          const pad = (r) => Array.from({ length: colCount }, (_, i) => r[i] || '');
          const header = '| ' + pad(matrix[0]).join(' | ') + ' |';
          const sep = '| ' + Array.from({ length: colCount }, () => '---').join(' | ') + ' |';
          const body = matrix.slice(1).map((r) => '| ' + pad(r).join(' | ') + ' |');
          return '\\n\\n' + [header, sep, ...body].join('\\n') + '\\n\\n';
        }
        if (['div', 'section', 'article', 'main', 'figure', 'figcaption'].includes(tag)) {
          const text = childrenMd().trim();
          return text ? '\\n' + text + '\\n' : '';
        }
        return childrenMd();
      }

      function extractCleanMarkdown(el, extraRemovals) {
        if (!el) return { markdown: '', plainLength: 0 };
        const clone = el.cloneNode(true);
        const removals = DEFAULT_NOISE_SELECTORS.concat(Array.isArray(extraRemovals) ? extraRemovals : []);
        for (const sel of removals) {
          if (!sel || typeof sel !== 'string') continue;
          try { clone.querySelectorAll(sel).forEach((n) => n.remove()); } catch {}
        }
        const markdown = nodeToMarkdown(clone)
          .replace(/[ \\t]+\\n/g, '\\n')
          .replace(/\\n{3,}/g, '\\n\\n')
          .trim();
        const plainLength = (clone.textContent || '').replace(/\\s+/g, '').length;
        return { markdown, plainLength };
      }

      function safeQuery(sel) {
        if (!sel || typeof sel !== 'string' || !sel.trim()) return null;
        try { return document.querySelector(sel.trim()); } catch { return null; }
      }

      function applyTransform(value, transform) {
        const raw = String(value ?? '');
        if (!transform || transform === 'trim') return raw.trim();
        if (transform === 'collapse_whitespace') return raw.replace(/\\s+/g, ' ').trim();
        if (transform === 'number') {
          const m = raw.match(/-?\\d+(?:,\\d{3})*(?:\\.\\d+)?/);
          return m ? m[0].replace(/,/g, '') : raw.trim();
        }
        if (transform === 'absolute_url') {
          const t = raw.trim();
          if (!t) return '';
          try {
            const resolved = new URL(t, window.location.href);
            if (/^\\/(?:url|redirect|out|link|goto)\\b/i.test(resolved.pathname)) {
              const inner =
                resolved.searchParams.get('q') ||
                resolved.searchParams.get('url') ||
                resolved.searchParams.get('target') ||
                resolved.searchParams.get('u');
              if (inner && /^https?:\\/\\//i.test(inner.trim())) {
                try {
                  return new URL(inner.trim()).href;
                } catch {}
              }
            }
            return resolved.href;
          } catch {
            return t;
          }
        }
        return raw.trim();
      }

      function readAttr(el, attr) {
        if (!el) return '';
        const mode = typeof attr === 'string' && attr.trim() ? attr.trim() : 'text';
        if (mode === 'text') return (el.innerText || el.textContent || '');
        if (mode === 'href') return el.getAttribute('href') || (el.href || '');
        if (mode === 'src') return el.getAttribute('src') || el.getAttribute('data-src') || el.getAttribute('data-original') || (el.src || '');
        if (mode === 'title') return el.getAttribute('title') || '';
        if (mode === 'alt') return el.getAttribute('alt') || '';
        return typeof el.getAttribute === 'function' ? (el.getAttribute(mode) || '') : '';
      }

      // 1. Primary extraction via rule.contentSelector (if provided)
      let chosenEl = null;
      let chosenResult = { markdown: '', plainLength: 0 };
      let usedSelector = undefined;

      if (rule && typeof rule.contentSelector === 'string' && rule.contentSelector.trim()) {
        const matched = safeQuery(rule.contentSelector);
        if (matched) {
          const res = extractCleanMarkdown(matched, rule.removeSelectors);
          if (res.plainLength >= 60) {
            chosenEl = matched;
            chosenResult = res;
            usedSelector = rule.contentSelector.trim();
          } else if (res.plainLength > chosenResult.plainLength) {
            chosenEl = matched;
            chosenResult = res;
            usedSelector = rule.contentSelector.trim();
          }
        }
      }

      // 2. Smart readability fallback (generic foreground modal via ARIA / position:fixed geometry, zero site hardcoding)
      function detectDetailOverlay() {
        const overlayCandidates = [];
        const seenOv = new Set();
        const checkOv = (el) => {
          if (!el || seenOv.has(el) || !isVisible(el)) return;
          if (el === document.body || el === document.documentElement) return;
          seenOv.add(el);
          const r = el.getBoundingClientRect();
          if (r.width < 320 || r.height < 260) return;
          const txt = (el.innerText || '').replace(/\\s+/g, ' ').trim();
          if (txt.length < 40) return;
          const st = window.getComputedStyle(el);
          const z = parseInt(st.zIndex || '0', 10) || 0;
          const isOv =
            (st.position === 'fixed' && z >= 10 && r.height >= window.innerHeight * 0.35) ||
            el.tagName.toLowerCase() === 'dialog' ||
            el.getAttribute('role') === 'dialog' ||
            el.getAttribute('aria-modal') === 'true';
          if (isOv) overlayCandidates.push({ el, txtLen: txt.length, z });
        };
        document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"], body > div, #app > div, #root > div, #__next > div').forEach(checkOv);
        if (overlayCandidates.length === 0) return null;
        overlayCandidates.sort((a, b) => b.z - a.z || b.txtLen - a.txtLen);
        return overlayCandidates[0].el;
      }
      const activeDetailModal = detectDetailOverlay();
      const detailSearchRoot =
        activeDetailModal && isVisible(activeDetailModal) ? activeDetailModal : document;

      if (!chosenEl || chosenResult.plainLength < 60) {
        const semanticSelectors = [
          '[itemprop="articleBody"]',
          '[class*="article-body" i]',
          '[class*="article_body" i]',
          '[class*="article-content" i]',
          '[class*="article_content" i]',
          '[class*="story-body" i]',
          '[class*="post-content" i]',
          '[class*="post_body" i]',
          '[class*="entry-content" i]',
          '[class*="note-content" i]',
          '[class*="detail-desc" i]',
          '[class*="detail-content" i]',
          '[class*="cententWrap" i]',
          '[class*="contentWrap" i]',
          '[class*="news_txt" i]',
          '.rich_media_content',
          '.markdown-body',
          'main article',
          'article',
        ];
        const broadMainSelectors = [
          'main',
          '[role="main"]',
          '#content',
          '.content',
          '[class*="articlecontent" i]',
          '[id*="article" i]',
        ];

        let bestEl = chosenEl;
        let bestRes = chosenResult;
        let bestScore = chosenResult.plainLength;

        for (const sel of semanticSelectors) {
          let nodes = [];
          try { nodes = Array.from(detailSearchRoot.querySelectorAll(sel)); } catch {}
          if (nodes.length === 0 && detailSearchRoot !== document) {
            try { nodes = Array.from(document.querySelectorAll(sel)); } catch {}
          }
          for (const node of nodes) {
            if (!isVisible(node)) continue;
            const res = extractCleanMarkdown(node, rule?.removeSelectors);
            if (res.plainLength < 40) continue;
            const pTextLen = Array.from(node.querySelectorAll('p'))
              .map((p) => (p.innerText || '').trim().length)
              .reduce((a, b) => a + b, 0);
            const linkLen = Array.from(node.querySelectorAll('a'))
              .map((a) => (a.innerText || '').trim().length)
              .reduce((a, b) => a + b, 0);
            const linkRatio = linkLen / Math.max(1, res.plainLength);
            const score = (pTextLen * 1.4 + res.plainLength * 0.6) * Math.max(0.2, 1 - linkRatio);
            if (score > bestScore) {
              bestScore = score;
              bestEl = node;
              bestRes = res;
            }
          }
          if (bestRes.plainLength >= 200) break;
        }

        // Paragraph-density fallback across generic containers
        if (bestRes.plainLength < 120) {
          const allPs = Array.from(document.querySelectorAll('p')).filter((p) => {
            if (!isVisible(p)) return false;
            if (p.closest('nav, header, footer, aside')) return false;
            return (p.innerText || '').trim().length >= 20;
          });
          const parentScores = new Map();
          for (const p of allPs) {
            const pLen = (p.innerText || '').trim().length;
            let anc = p.parentElement;
            let depth = 0;
            while (anc && anc !== document.body && anc !== document.documentElement && depth < 3) {
              const weight = depth === 0 ? 1.0 : depth === 1 ? 0.75 : 0.45;
              parentScores.set(anc, (parentScores.get(anc) || 0) + pLen * weight);
              anc = anc.parentElement;
              depth++;
            }
          }
          let topParent = null;
          let topParentScore = 0;
          for (const [el, sc] of parentScores.entries()) {
            const linkLen = Array.from(el.querySelectorAll('a'))
              .map((a) => (a.innerText || '').trim().length)
              .reduce((a, b) => a + b, 0);
            const totalLen = Math.max(1, (el.innerText || '').trim().length);
            if (linkLen / totalLen > 0.45) continue;
            if (sc > topParentScore) {
              topParentScore = sc;
              topParent = el;
            }
          }
          if (topParent) {
            const res = extractCleanMarkdown(topParent, rule?.removeSelectors);
            if (res.plainLength > bestRes.plainLength) {
              bestEl = topParent;
              bestRes = res;
            }
          }
        }

        // Broad <main> / [role="main"] fallback only if semantic selectors and paragraph density found < 120 chars
        if (bestRes.plainLength < 120) {
          for (const sel of broadMainSelectors) {
            let nodes = [];
            try { nodes = Array.from(detailSearchRoot.querySelectorAll(sel)); } catch {}
            for (const node of nodes) {
              if (!isVisible(node)) continue;
              const res = extractCleanMarkdown(node, rule?.removeSelectors);
              if (res.plainLength > bestRes.plainLength) {
                bestEl = node;
                bestRes = res;
              }
            }
          }
        }

        // Generic non-link text-density div/section fallback for classic CMS / entity / non-<p> detail pages
        if (bestRes.plainLength < 120) {
          const blocks = Array.from(detailSearchRoot.querySelectorAll('div, section')).slice(0, 600);
          let bestDivScore = 0;
          let bestDivEl = null;
          for (const el of blocks) {
            if (!isVisible(el) || el.closest('nav, header, footer, aside')) continue;
            const rawText = (el.innerText || '').replace(/\\s+/g, ' ').trim();
            if (rawText.length < 100 || rawText.length > 30000) continue;
            const linkLen = Array.from(el.querySelectorAll('a'))
              .map((a) => (a.innerText || '').trim().length)
              .reduce((a, b) => a + b, 0);
            const linkRatio = linkLen / Math.max(1, rawText.length);
            if (linkRatio > 0.48) continue;
            const childDivCount = el.querySelectorAll('div, section').length;
            const compactness = 1 / (1 + childDivCount * 0.06);
            const sc = rawText.length * (1 - linkRatio) * compactness;
            if (sc > bestDivScore) {
              bestDivScore = sc;
              bestDivEl = el;
            }
          }
          if (bestDivEl) {
            const res = extractCleanMarkdown(bestDivEl, rule?.removeSelectors);
            if (res.plainLength > bestRes.plainLength) {
              bestEl = bestDivEl;
              bestRes = res;
            }
          }
        }

        if (bestEl && bestRes.plainLength >= chosenResult.plainLength) {
          chosenEl = bestEl;
          chosenResult = bestRes;
          usedSelector = buildSelector(bestEl) || usedSelector;
        }
      }

      if (chosenEl) {
        applyHighlight(chosenEl, '已高亮提取正文');
      }

      // 3. Metadata extraction
      const titleEl = safeQuery(rule?.titleSelector) || document.querySelector('article h1, main h1, h1');
      const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
      const title = (titleEl?.innerText || titleEl?.textContent || ogTitle || document.title || '')
        .replace(/\\s+/g, ' ')
        .trim();

      const authorEl =
        safeQuery(rule?.authorSelector) ||
        document.querySelector('[rel="author"], [itemprop="author"], [class*="byline"], [class*="author-name"]');
      const metaAuthor = document.querySelector('meta[name="author"]')?.getAttribute('content') || '';
      let author = (authorEl?.innerText || authorEl?.textContent || metaAuthor || '')
        .replace(/\\s+/g, ' ')
        .trim();
      if (author.length > 80) author = '';

      const explicitDateEl = rule?.dateSelector ? safeQuery(rule.dateSelector) : null;
      const fallbackDateEl = document.querySelector(
        'time[datetime], [itemprop="datePublished"], time, [class*="publish-time"], [class*="article-date"], [class*="publish_time"], [class*="pub-time"], [class*="post-time"], [class*="create-time"]'
      );
      const dateEl = explicitDateEl || fallbackDateEl;
      const jsonLdDates = [];
      try {
        const ldScripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
        for (const sc of ldScripts) {
          const txt = sc.textContent || '';
          const m = txt.match(/"(?:datePublished|dateCreated|uploadDate|publishDate)"\\s*:\\s*"([^"]{6,40})"/i);
          if (m && m[1]) {
            const val = m[1].trim();
            if (val && !jsonLdDates.includes(val)) jsonLdDates.push(val);
            if (jsonLdDates.length >= 4) break;
          }
        }
      } catch {}
      const metaDateSelectors = [
        'meta[property="article:published_time"]',
        'meta[property="og:release_date"]',
        'meta[name="pubdate"]',
        'meta[name="publishdate"]',
        'meta[name="PublishDate"]',
        'meta[name="publish_date"]',
        'meta[name="weibo:article:create_at"]',
        'meta[name="DC.date.issued"]',
        'meta[name="date"]',
        'meta[itemprop="datePublished"]',
      ];
      const metaDates = [];
      for (const ms of metaDateSelectors) {
        const val = document.querySelector(ms)?.getAttribute('content')?.trim();
        if (val && !metaDates.includes(val)) {
          metaDates.push(val);
          if (metaDates.length >= 4) break;
        }
      }
      let headerClockDate = '';
      try {
        const headSample = ((document.querySelector('article, main, #content') || document.body)?.innerText || '').replace(/\\s+/g, ' ').slice(0, 1200);
        const tsM = headSample.match(/(?:19|20)\\d{2}\\s*[-/.年]\\s*(?:1[0-2]|0?[1-9])\\s*[-/.月]\\s*(?:3[01]|[12]\\d|0?[1-9])\\s*日?\\s+\\d{1,2}:\\d{2}(?::\\d{2})?/);
        if (tsM) {
          headerClockDate = tsM[0];
        } else {
          const labeledM = headSample.match(/(?:发布时间|发表时间|发稿时间|发布日期|Published(?:\\s+On)?|Posted(?:\\s+On)?)\\s*[:：]\\s*((?:19|20)\\d{2}\\s*[-/.年]\\s*(?:1[0-2]|0?[1-9])\\s*[-/.月]\\s*(?:3[01]|[12]\\d|0?[1-9])\\s*日?)/i);
          if (labeledM) headerClockDate = labeledM[1];
        }
      } catch {}
      const cleanDateVal = (v) => String(v || '').replace(/\\s+/g, ' ').trim();
      const explicitElText = explicitDateEl
        ? cleanDateVal(explicitDateEl.getAttribute('datetime') || explicitDateEl.innerText || explicitDateEl.textContent)
        : '';
      const structuredDates = [
        ...jsonLdDates,
        ...metaDates,
        cleanDateVal(fallbackDateEl?.getAttribute('datetime') || ''),
      ].filter((v) => v && v.length <= 80);
      const fallbackDates = [
        cleanDateVal(fallbackDateEl?.innerText || fallbackDateEl?.textContent || ''),
        cleanDateVal(headerClockDate),
      ].filter((v) => v && v.length <= 80);
      const rawDateInfo = {
        explicit: explicitElText && explicitElText.length <= 80 ? explicitElText : '',
        structured: structuredDates,
        fallback: fallbackDates,
      };
      const publishedAt =
        rawDateInfo.explicit ||
        rawDateInfo.structured[0] ||
        rawDateInfo.fallback[0] ||
        '';

      // Optional extraFields
      const extraFields = {};
      if (rule && Array.isArray(rule.extraFields)) {
        for (const field of rule.extraFields) {
          if (!field || !field.key || !field.selector) continue;
          const target = safeQuery(field.selector);
          const rawVal = readAttr(target, field.attr);
          extraFields[field.key] = applyTransform(rawVal, field.transform);
        }
      }

      // 3b. Dedicated summary extraction (AI摘要 / 导语 / rule.summarySelector)
      let summary = '';
      let usedSummarySelector = undefined;
      const cleanSummaryText = (rawText) =>
        String(rawText || '')
          .replace(/^(?:AI\\s*摘要|AI\\s*总结|智能摘要|文章摘要|内容摘要|核心要点|摘要)\\s*[:：]?\\s*/i, '')
          .replace(/\\s*(?:展开全文|展开摘要|展开|收起|折叠|阅读全文|查看完整摘要|\\.\\.\\.\\s*展开)\\s*$/g, '')
          .replace(/\\s+/g, ' ')
          .trim();

      if (rule && typeof rule.summarySelector === 'string' && rule.summarySelector.trim()) {
        const sumEl = safeQuery(rule.summarySelector);
        if (sumEl) {
          const sumClone = sumEl.cloneNode(true);
          sumClone.querySelectorAll('button, [role="button"], script, style, svg').forEach((n) => n.remove());
          const candidate = cleanSummaryText(sumClone.innerText || sumClone.textContent || '');
          if (candidate.length >= 12) {
            summary = candidate.slice(0, 600);
            usedSummarySelector = rule.summarySelector.trim();
          }
        }
      }

      if (!summary) {
        const summarySelectors = [
          '[class*="ai-summary"]',
          '[class*="aisummary"]',
          '[class*="article-summary"]',
          '[class*="story-summary"]',
          '[class*="news-summary"]',
          '[class*="summary-content"]',
          '[class*="summary-box"]',
          '[class*="abstract"]',
          '[class*="digest"]',
          '[data-testid*="summary"]',
        ];
        for (const sSel of summarySelectors) {
          const el = safeQuery(sSel);
          if (!el || !isVisible(el)) continue;
          const clone = el.cloneNode(true);
          clone.querySelectorAll('button, [role="button"], script, style, svg').forEach((n) => n.remove());
          const txt = cleanSummaryText(clone.innerText || clone.textContent || '');
          if (txt.length >= 12 && txt.length <= 900) {
            summary = txt.slice(0, 600);
            usedSummarySelector = buildSelector(el) || sSel;
            break;
          }
        }
      }

      if (!summary) {
        // Scan for visible blocks explicitly labeled "AI摘要" / "文章摘要" / "内容摘要"
        const labelNodes = Array.from(document.querySelectorAll('div, section, aside, p, span, h2, h3, h4')).slice(0, 1200);
        for (const node of labelNodes) {
          if (!isVisible(node)) continue;
          const directTxt = (node.innerText || '').trim();
          if (directTxt.length < 2 || directTxt.length > 18) continue;
          if (!/^(?:AI\\s*摘要|AI\\s*总结|智能摘要|文章摘要|内容摘要|核心要点)$/i.test(directTxt)) continue;
          let box = node.parentElement;
          for (let d = 0; d < 3 && box && box !== document.body; d++) {
            const clone = box.cloneNode(true);
            clone.querySelectorAll('button, [role="button"], script, style, svg').forEach((n) => n.remove());
            const txt = cleanSummaryText(clone.innerText || clone.textContent || '');
            if (txt.length >= 20 && txt.length <= 900) {
              summary = txt.slice(0, 600);
              usedSummarySelector = buildSelector(box);
              break;
            }
            box = box.parentElement;
          }
          if (summary) break;
        }
      }

      if (!summary && rule && rule.wantSummary && chosenResult.markdown) {
        // Fallback: take clean lead 1-2 sentences (~140 chars) from article body
        const plainBody = chosenResult.markdown
          .replace(/!\\[[^\\]]*\\]\\([^)]+\\)/g, '')
          .replace(/\\[([^\\]]+)\\]\\([^)]+\\)/g, '$1')
          .replace(/^[#>*\\-\\d.\\s]+/gm, '')
          .replace(/\\s+/g, ' ')
          .trim();
        if (plainBody) {
          const sentences = plainBody.match(/[^。！？.!?]+[。！？.!?]?/g) || [plainBody];
          let lead = '';
          for (const s of sentences) {
            if ((lead + s).length > 165 && lead.length >= 45) break;
            lead += s;
            if (lead.length >= 110) break;
          }
          summary = (lead || plainBody.slice(0, 140)).trim();
        }
      }

      // 3c. Structured Comments Extraction (universal across Xiaohongshu / Weibo / Zhihu / News / Forums)
      let extractedComments = undefined;
      let commentCount = undefined;
      let commentsText = undefined;
      let usedCommentsSelector = undefined;
      let usedCommentItemSelector = undefined;
      let usedCommentScrollSelector = rule?.comments?.scrollContainerSelector || undefined;

      if (rule && (rule.wantComments || rule.comments?.enabled)) {
        const cRule = rule.comments || {};
        const maxComments =
          typeof cRule.maxComments === 'number' && cRule.maxComments >= 1
            ? Math.min(100, Math.floor(cRule.maxComments))
            : 20;

        // Open Shadow DOM piercing helper so Web Component comment widgets (Bilibili/Reddit/etc.) work natively
        const queryAllDeep = (root, sel) => {
          const out = [];
          const walk = (r, depth) => {
            if (!r || depth > 4) return;
            try { out.push(...Array.from(r.querySelectorAll(sel))); } catch {}
            try {
              const all = r.querySelectorAll('*');
              for (let i = 0; i < all.length && i < 2200; i++) {
                if (all[i].shadowRoot) walk(all[i].shadowRoot, depth + 1);
              }
            } catch {}
          };
          walk(root, 0);
          return out;
        };

        let cContainer = null;
        if (typeof cRule.containerSelector === 'string' && cRule.containerSelector.trim()) {
          cContainer = queryAllDeep(document, cRule.containerSelector.trim())[0] || safeQuery(cRule.containerSelector);
          if (cContainer) usedCommentsSelector = cRule.containerSelector.trim();
        }
        if (!cContainer) {
          const cSelectors = [
            '[class*="comments-container" i]',
            '[class*="comment-list" i]',
            '[class*="comments-list" i]',
            '[class*="comment-tree" i]',
            '[class*="comments-el" i]',
            '[class*="comment-area" i]',
            '[class*="comment-box" i]',
            '[class*="comment-wrap" i]',
            '[class*="comm_list" i]',
            '[class*="comm-list" i]',
            '[class*="reply-list" i]',
            '[class*="discussion" i]',
            'section[aria-label*="comment" i]',
            '[id*="post_comm" i]',
            '[id*="comment" i]',
            '[data-testid*="comment" i]',
          ];
          for (const cs of cSelectors) {
            let nodes = queryAllDeep(detailSearchRoot, cs);
            if (nodes.length === 0 && detailSearchRoot !== document) {
              nodes = queryAllDeep(document, cs);
            }
            const vis = nodes.filter((n) => isVisible(n) && (n.innerText || '').trim().length >= 4);
            if (vis.length > 0) {
              cContainer = vis[0];
              usedCommentsSelector = buildSelector(vis[0]) || cs;
              break;
            }
          }
        }

        const cScope = cContainer || detailSearchRoot;
        if (cContainer && !usedCommentScrollSelector) {
          let anc = cContainer;
          while (anc && anc !== document.body && anc !== document.documentElement) {
            const st = window.getComputedStyle(anc);
            if (/(auto|scroll)/.test(st.overflowY || '') && anc.scrollHeight > anc.clientHeight + 16) {
              usedCommentScrollSelector = buildSelector(anc);
              break;
            }
            anc = anc.parentElement;
          }
        }

        // Read total comment count label (e.g. "共 5 条评论")
        const scopeTextForCount = (cContainer?.innerText || detailSearchRoot?.innerText || '').slice(0, 3000);
        const totalCntMatch = scopeTextForCount.match(/(?:共\\s*(\\d+)\\s*条评论|(\\d+)\\s*条评论|(\\d+)\\s*comments?)/i);
        if (totalCntMatch) {
          commentCount = totalCntMatch[1] || totalCntMatch[2] || totalCntMatch[3];
        }

        // Discover comment item elements (including open Shadow DOM)
        let rawItems = [];
        if (typeof cRule.itemSelector === 'string' && cRule.itemSelector.trim()) {
          rawItems = queryAllDeep(cScope, cRule.itemSelector.trim());
          if (rawItems.length === 0 && cScope !== document) {
            rawItems = queryAllDeep(document, cRule.itemSelector.trim());
          }
          if (rawItems.length > 0) usedCommentItemSelector = cRule.itemSelector.trim();
        }
        if (rawItems.length === 0) {
          const itemSelectors = [
            '.comtr',
            '[class*="comment-item" i]',
            '[class*="comment_item" i]',
            '[class*="commentitem" i]',
            '[class*="comment-card" i]',
            '[class*="reply-item" i]',
            '[class*="replyitem" i]',
            '[class*="feed-comment" i]',
            'li[class*="comment" i]',
            'li[class*="entry" i]',
            'article[class*="comment" i]',
            'tr[class*="comtr" i]',
          ];
          for (const isel of itemSelectors) {
            let found = queryAllDeep(cScope, isel);
            found = found.filter((n) => isVisible(n) && (n.innerText || '').trim().length >= 3);
            const leaf = found.filter((n) => !found.some((o) => o !== n && n.contains(o)));
            if (leaf.length > 0) {
              rawItems = leaf;
              usedCommentItemSelector = isel;
              break;
            }
          }
          // Generic repeated-sibling fallback when a site uses arbitrary non-semantic item classes
          if (rawItems.length === 0 && cContainer) {
            const blocks = queryAllDeep(cContainer, 'tr, li, article, div').filter(
              (n) => isVisible(n) && (n.innerText || '').trim().length >= 8 && n.getBoundingClientRect().height >= 24 && n.getBoundingClientRect().height <= 600
            );
            const groups = new Map();
            for (const b of blocks.slice(0, 180)) {
              const cls = stableClasses(b);
              const k = cls.length ? b.tagName.toLowerCase() + '.' + cls.slice(0, 2).map(cssEscape).join('.') : '';
              if (!k) continue;
              if (!groups.has(k)) groups.set(k, []);
              groups.get(k).push(b);
            }
            let bestK = '';
            let bestG = [];
            for (const [k, arr] of groups.entries()) {
              const leaf = arr.filter((n) => !arr.some((o) => o !== n && n.contains(o)));
              if (leaf.length > bestG.length) { bestK = k; bestG = leaf; }
            }
            if (bestG.length >= 1) {
              rawItems = bestG;
              usedCommentItemSelector = bestK;
            }
          }
        } else {
          // Ensure no wrapper duplicates
          rawItems = rawItems.filter((n) => isVisible(n) && !rawItems.some((o) => o !== n && n.contains(o)));
        }

        const firstMatchText = (root, selectors) => {
          for (const s of selectors) {
            if (!s) continue;
            try {
              const el = root.querySelector(s) || (root.shadowRoot ? root.shadowRoot.querySelector(s) : null);
              if (el) {
                const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
                if (t) return t;
              }
            } catch {}
          }
          return '';
        };

        const parsedList = [];
        const seenComments = new Set();
        for (const item of rawItems) {
          if (parsedList.length >= maxComments) break;
          const clsStr = String(item.className || '');
          const indentImg = item.querySelector('td.ind img');
          const indentWidth = indentImg ? parseInt(indentImg.getAttribute('width') || '0', 10) || 0 : 0;
          const isReply =
            indentWidth > 0 ||
            /sub|reply/i.test(clsStr) ||
            Boolean(item.closest('[class*="reply-container" i], [class*="sub-comment" i], [class*="children" i]'));

          let cAuthor = firstMatchText(item, [
            cRule.authorSelector,
            'a.hnuser',
            '.nick',
            '[class*="uname" i]',
            '[class*="author" i] a',
            '[class*="author" i] [class*="name" i]',
            '[class*="user-name" i]',
            '[class*="username" i]',
            '[class*="nickname" i]',
            '[class*="nick" i]',
            'a[href*="/user" i]',
            'a[href*="profile" i]',
            'a.name',
            '.name',
          ]);
          cAuthor = cAuthor.replace(/\\s*(作者|楼主|Author)\\s*/gi, '($1)').trim().slice(0, 48);

          let cContent = firstMatchText(item, [
            cRule.contentSelector,
            '.commtext',
            '.p_content',
            '.comm_con',
            '[class*="comm-text" i]',
            '[class*="comment-content" i]',
            '[class*="comment-text" i]',
            '[class*="reply-content" i]',
            '[class*="content" i] [class*="text" i]',
            '.content',
            'p',
          ]);

          let cTime = firstMatchText(item, [
            cRule.timeSelector,
            '.age',
            '[class*="date" i]',
            '[class*="time" i]',
            'time',
          ]);
          cTime = cTime.replace(/\\s*(回复|赞|删除|举报).*$/g, '').trim().slice(0, 40);

          let cLikes = firstMatchText(item, [
            cRule.likesSelector,
            '[class*="like-wrapper" i] [class*="count" i]',
            '[class*="like-count" i]',
            '[class*="support" i]',
            '[class*="agree" i]',
            '[class*="praise" i]',
            '.like .count',
          ]);
          if (cLikes && !/\\d/.test(cLikes)) cLikes = '';
          cLikes = cLikes.replace(/[^0-9.kKwW万+]/g, '').slice(0, 16);

          if (!cContent) {
            // Check for sticker/image-only comment inside content container
            const imgInContent = item.querySelector('[class*="content"] img, [class*="note-text"] img, [class*="comment-picture"] img');
            if (imgInContent) {
              const alt = (imgInContent.getAttribute('alt') || '').trim();
              cContent = alt ? '[' + alt.replace(/[\\[\\]]/g, '') + ']' : '[图片/表情]';
            }
          }

          if (!cContent) {
            // Clean fallback from full item text (avoid ASCII-only \\b around Chinese tokens)
            let fallbackTxt = (item.innerText || '').replace(/\\s+/g, ' ').trim();
            const rawAuthor = cAuthor.replace(/\\(作者\\)/g, '').trim();
            if (rawAuthor && fallbackTxt.startsWith(rawAuthor)) {
              fallbackTxt = fallbackTxt.slice(rawAuthor.length).trim();
            }
            if (cTime) fallbackTxt = fallbackTxt.replace(cTime, '').trim();
            fallbackTxt = fallbackTxt
              .replace(/(?:^|\\s)(?:赞|回复|举报|收起|作者|楼主)(?=\\s|$)/g, ' ')
              .replace(/展开\\s*\\d*\\s*条?回复/g, ' ')
              .replace(/\\s+/g, ' ')
              .trim();
            cContent = fallbackTxt;
          }

          cContent = cContent.replace(/\\s+/g, ' ').trim().slice(0, 600);
          if (!cContent || cContent.length < 1) continue;
          const dedupKey = (cAuthor || '') + '|' + cContent;
          if (seenComments.has(dedupKey)) continue;
          seenComments.add(dedupKey);

          parsedList.push({
            author: cAuthor || undefined,
            content: cContent,
            time: cTime || undefined,
            likes: cLikes || undefined,
            isReply,
          });
        }

        extractedComments = parsedList;
        if (!commentCount && parsedList.length > 0) {
          commentCount = String(parsedList.length);
        }
        if (parsedList.length > 0) {
          commentsText = parsedList
            .map((c, idx) => {
              const prefix = c.isReply ? (idx + 1) + '. ↳ ' : (idx + 1) + '. ';
              const who = c.author ? '**' + c.author + '**' : '用户';
              const metaParts = [];
              if (c.time) metaParts.push(c.time);
              if (c.likes) metaParts.push('赞 ' + c.likes);
              const meta = metaParts.length > 0 ? '（' + metaParts.join(' · ') + '）' : '';
              return prefix + who + meta + '：' + c.content;
            })
            .join('\\n');
        }
      }

      // 4. Gentle paywall / subscription detection (non-blocking, preserves readable teaser)
      const paywallKeywords = [
        '订户专享',
        '订阅早报',
        '成为订户',
        '继续阅读全文',
        '订户限定',
        '会员专享',
        '付费阅读',
        '订阅解锁',
        '登录后阅读全文',
        'Subscribe to read',
        'Subscribe to continue',
        'Subscriber-only',
        'Members only',
      ];
      const pageTextSample = (document.body?.innerText || '').slice(0, 5000);
      const hasPaywallKeyword = paywallKeywords.some((kw) =>
        pageTextSample.toLowerCase().includes(kw.toLowerCase())
      );
      const paywallHint = Boolean(hasPaywallKeyword && chosenResult.plainLength < 650);
      const paywallNotice = paywallHint
        ? '（注：该篇可能为订阅/登录专享内容，可在左侧浏览区登录后重试）'
        : undefined;

      let finalContent = chosenResult.markdown;
      if (paywallNotice) {
        finalContent = finalContent ? finalContent + '\\n\\n' + paywallNotice : paywallNotice;
      }

      return {
        title,
        author: author || undefined,
        publishedAt: publishedAt || undefined,
        rawDateInfo,
        summary: summary || undefined,
        content: finalContent,
        markdown: finalContent,
        usedSelector,
        usedSummarySelector,
        extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined,
        comments: extractedComments,
        commentCount: commentCount || undefined,
        commentsText: commentsText || undefined,
        usedCommentsSelector,
        usedCommentItemSelector,
        usedCommentScrollSelector,
        paywallHint,
        paywallNotice,
      };
    })(${serializedRule})`;

    type RawDetailExtractResult = DetailExtractResult & {
      rawDateInfo?: {
        explicit?: string;
        structured?: string[];
        fallback?: string[];
      };
    };

    const mainResult = (await wc.executeJavaScript(script, true)) as RawDetailExtractResult;

    // Cross-frame fallback: if comments are requested and main frame found 0 comments, check loaded comment subframes (e.g. Disqus / Giscus / IT之家 iframe)
    if (wantComments && (!mainResult.comments || mainResult.comments.length === 0)) {
      try {
        const subframes = (wc.mainFrame?.frames || []).filter(
          (f) => f && f !== wc.mainFrame && /^https?:\/\//i.test(f.url || '')
        );
        // Prioritize subframes whose URL mentions comment/cmt/disqus/giscus/reply
        subframes.sort((a, b) => {
          const score = (u: string) => (/comment|cmt|disqus|giscus|utteranc|reply/i.test(u) ? 1 : 0);
          return score(b.url || '') - score(a.url || '');
        });
        for (const frame of subframes.slice(0, 4)) {
          const subRes = (await Promise.race([
            frame.executeJavaScript(script, true).catch(() => null),
            sleep(3500).then(() => null),
          ])) as DetailExtractResult | null;
          if (subRes && Array.isArray(subRes.comments) && subRes.comments.length > 0) {
            mainResult.comments = subRes.comments;
            mainResult.commentCount = subRes.commentCount || String(subRes.comments.length);
            mainResult.commentsText = subRes.commentsText;
            mainResult.usedCommentsSelector = subRes.usedCommentsSelector;
            mainResult.usedCommentItemSelector = subRes.usedCommentItemSelector;
            break;
          }
        }
      } catch {
        // Ignore cross-frame inspection errors
      }
    }

    const rawDateInfo = mainResult.rawDateInfo;
    delete mainResult.rawDateInfo;
    const normMainDate = rawDateInfo
      ? selectBestPublishDate({
          explicit: rawDateInfo.explicit,
          structured: rawDateInfo.structured,
          fallback: rawDateInfo.fallback,
          url: this.getCurrentUrl(),
        })
      : pickHigherPrecisionDate({
          incoming: mainResult.publishedAt,
          url: this.getCurrentUrl(),
        });
    if (normMainDate.formatted) {
      mainResult.publishedAt = normMainDate.formatted;
    } else if (rawDateInfo) {
      // Do not fall back to a rejected SSR crawl-clock timestamp
      mainResult.publishedAt = undefined;
    } else if (mainResult.publishedAt) {
      mainResult.publishedAt = normalizeDateTime(mainResult.publishedAt).formatted || mainResult.publishedAt;
    }

    return mainResult;
  }

  /**
   * Read-only universal DOM microscope (supports CSS selector, text search, open Shadow DOM,
   * scrollIntoView lazy-trigger, and Electron subframes) so the AI Agent can self-diagnose & self-repair rules!
   */
  async inspectDom(params: {
    selector?: string;
    searchText?: string;
    scrollIntoView?: boolean;
    includeIframes?: boolean;
    maxMatches?: number;
  }): Promise<DomInspectResult> {
    const cleanSel = typeof params.selector === 'string' ? params.selector.trim() : '';
    const cleanSearch = typeof params.searchText === 'string' ? params.searchText.trim() : '';
    const scrollIntoView = params.scrollIntoView !== false;
    const includeIframes = params.includeIframes !== false;
    const maxMatches = Math.max(1, Math.min(8, Math.floor(params.maxMatches ?? 4)));


    const wc = this.getWebContents();
    const buildInspectScript = (doScroll: boolean, frameUrlTag?: string) => {
      const selJson = JSON.stringify(cleanSel);
      const searchJson = JSON.stringify(cleanSearch);
      const frameTagJson = JSON.stringify(frameUrlTag || '');
      return `(() => {
        const targetSel = ${selJson};
        const targetSearch = ${searchJson}.toLowerCase();
        const frameTag = ${frameTagJson};
        const maxM = ${maxMatches};
        const IGNORE_CLS = /^(active|selected|current|hover|focus|open|show|hide|visible|disabled|loading|loaded|first|last|odd|even|clearfix|ng-|v-|__wh|js-|is-|has-)/i;
        const HASH_CLS = /(^css-[a-z0-9]{4,}$|^sc-[a-z0-9]{5,}$|^_[a-z0-9]{6,}$|[0-9a-f]{7,}|\\[|\\]|\\/|:)/i;

        function cssEsc(s) {
          if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
          return String(s).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
        }
        function stableCls(el) {
          if (!el || !el.classList) return [];
          return Array.from(el.classList)
            .filter((c) => c && c.length <= 36 && !IGNORE_CLS.test(c) && !HASH_CLS.test(c) && !/^[a-z]{1,2}-[0-9]+$/.test(c))
            .slice(0, 2);
        }
        function isVis(el) {
          if (!el || !(el instanceof Element)) return false;
          const st = window.getComputedStyle(el);
          if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }
        function buildSel(el) {
          if (!el || !(el instanceof Element)) return '';
          const tag = el.tagName.toLowerCase();
          if (el.id && /^[a-zA-Z][a-zA-Z0-9_-]{0,36}$/.test(el.id) && !/[0-9]{5,}/.test(el.id)) {
            return '#' + cssEsc(el.id);
          }
          const cls = stableCls(el);
          return cls.length ? tag + '.' + cls.map(cssEsc).join('.') : tag;
        }
        function simplify(el, maxLen) {
          try {
            const clone = el.cloneNode(true);
            clone.querySelectorAll('script, style, svg, noscript, path, template').forEach((n) => n.remove());
            const all = [clone, ...Array.from(clone.querySelectorAll('*'))];
            const keep = new Set(['class', 'id', 'href', 'src', 'title', 'alt', 'data-testid', 'rel', 'datetime', 'role']);
            for (const n of all) {
              if (!(n instanceof Element)) continue;
              for (const a of Array.from(n.attributes)) {
                if (!keep.has(a.name.toLowerCase())) n.removeAttribute(a.name);
                else if (a.value && a.value.length > 100) n.setAttribute(a.name, a.value.slice(0, 100) + '...');
              }
            }
            const h = clone.outerHTML.replace(/\\s+/g, ' ').trim();
            return h.length > maxLen ? h.slice(0, maxLen) + '...' : h;
          } catch { return ''; }
        }
        function queryAllDeep(root, sel) {
          const out = [];
          const walk = (r, inShadow, depth) => {
            if (!r || depth > 4) return;
            try {
              for (const n of Array.from(r.querySelectorAll(sel))) {
                out.push({ el: n, inShadow });
              }
            } catch {}
            try {
              const all = r.querySelectorAll('*');
              for (let i = 0; i < all.length && i < 2400; i++) {
                if (all[i].shadowRoot) walk(all[i].shadowRoot, true, depth + 1);
              }
            } catch {}
          };
          walk(root, false, 0);
          return out;
        }

        let matchedPairs = [];
        if (targetSel) {
          matchedPairs = queryAllDeep(document, targetSel);
          if (targetSearch) {
            matchedPairs = matchedPairs.filter((p) => (p.el.innerText || p.el.textContent || '').toLowerCase().includes(targetSearch));
          }
        } else if (targetSearch) {
          const allDeep = queryAllDeep(document, 'div, section, article, ul, ol, table, li, tr, h1, h2, h3, h4, p, span, a, button');
          const hits = allDeep.filter((p) => {
            const t = (p.el.innerText || '').replace(/\\s+/g, ' ').trim();
            return t.length >= targetSearch.length && t.length <= 8000 && t.toLowerCase().includes(targetSearch);
          });
          // Prefer tightest nodes that contain the search text (plus walk up 1 parent if node is just a short label)
          const leafHits = hits.filter((p) => !hits.some((o) => o !== p && p.el.contains(o.el)));
          const expanded = [];
          const seenEl = new Set();
          for (const h of leafHits.slice(0, maxM * 2)) {
            let target = h.el;
            const txtLen = (target.innerText || '').trim().length;
            if (txtLen < 60 && target.parentElement && target.parentElement !== document.body) {
              const parentTxtLen = (target.parentElement.innerText || '').trim().length;
              if (parentTxtLen > txtLen + 10 && parentTxtLen < 12000) {
                target = target.parentElement;
              }
            }
            if (seenEl.has(target)) continue;
            seenEl.add(target);
            expanded.push({ el: target, inShadow: h.inShadow });
          }
          matchedPairs = expanded;
        }

        let scrolled = false;
        if (${doScroll} && matchedPairs.length > 0) {
          try {
            matchedPairs[0].el.scrollIntoView({ behavior: 'auto', block: 'center' });
            window.dispatchEvent(new Event('scroll'));
            let anc = matchedPairs[0].el.parentElement;
            while (anc && anc !== document.body) {
              const st = getComputedStyle(anc);
              if (/(auto|scroll)/.test(st.overflowY || '') && anc.scrollHeight > anc.clientHeight + 16) {
                anc.dispatchEvent(new Event('scroll'));
                break;
              }
              anc = anc.parentElement;
            }
            scrolled = true;
          } catch {}
        }

        const iframes = Array.from(document.querySelectorAll('iframe')).slice(0, 12).map((fr, idx) => {
          const r = fr.getBoundingClientRect();
          let sameOrigin = false;
          let textLength = undefined;
          let sampleText = undefined;
          try {
            const doc = fr.contentDocument;
            if (doc && doc.body) {
              sameOrigin = true;
              const t = (doc.body.innerText || '').replace(/\\s+/g, ' ').trim();
              textLength = t.length;
              sampleText = t.slice(0, 200);
            }
          } catch {}
          return {
            index: idx,
            id: fr.id || undefined,
            src: fr.getAttribute('src') || fr.src || '',
            width: Math.round(r.width),
            height: Math.round(r.height),
            sameOrigin,
            textLength,
            sampleText,
          };
        });

        const matches = matchedPairs.slice(0, maxM).map(({ el, inShadow }) => {
          const r = el.getBoundingClientRect();
          let scrollableAncestor = undefined;
          let anc = el;
          while (anc && anc !== document.body && anc !== document.documentElement) {
            const st = getComputedStyle(anc);
            if (/(auto|scroll)/.test(st.overflowY || '') && anc.scrollHeight > anc.clientHeight + 16) {
              scrollableAncestor = buildSel(anc);
              break;
            }
            anc = anc.parentElement;
          }
          // Discover top repeated child selectors inside this matched container
          const childMap = new Map();
          const kids = Array.from(el.querySelectorAll('tr, li, article, div')).slice(0, 220);
          for (const k of kids) {
            if (!isVis(k)) continue;
            const kt = (k.innerText || '').replace(/\\s+/g, ' ').trim();
            if (kt.length < 6) continue;
            const ks = buildSel(k);
            if (!ks || ks === 'div') continue;
            if (!childMap.has(ks)) childMap.set(ks, []);
            childMap.get(ks).push({ el: k, txt: kt });
          }
          const childRepeatedSelectors = Array.from(childMap.entries())
            .map(([selector, arr]) => ({
              selector,
              count: arr.length,
              sampleText: arr[0]?.txt.slice(0, 120) || '',
            }))
            .filter((x) => x.count >= 2)
            .sort((a, b) => b.count - a.count)
            .slice(0, 5);

          const fullTxt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          return {
            selector: buildSel(el),
            tag: el.tagName.toLowerCase(),
            inShadowDom: inShadow,
            ...(frameTag ? { inIframe: frameTag } : {}),
            visible: isVis(el),
            textLength: fullTxt.length,
            rect: {
              x: Math.round(r.x),
              y: Math.round(r.y),
              width: Math.round(r.width),
              height: Math.round(r.height),
            },
            scrollableAncestor,
            textSample: fullTxt.slice(0, 700),
            outerHtmlSample: simplify(el, 900),
            ...(childRepeatedSelectors.length > 0 ? { childRepeatedSelectors } : {}),
          };
        });

        return {
          ok: true,
          url: window.location.href,
          matchCount: matchedPairs.length,
          scrolledIntoView: scrolled,
          iframes,
          matches,
        };
      })()`;
    };

    let result = (await wc.executeJavaScript(
      buildInspectScript(scrollIntoView),
      true
    )) as DomInspectResult;

    // If we scrolled an element into view, wait 950ms for scroll-triggered AJAX/IntersectionObserver hydration and re-read fresh DOM!
    if (scrollIntoView && result.scrolledIntoView) {
      await sleep(950);
      const refreshed = (await wc.executeJavaScript(
        buildInspectScript(false),
        true
      )) as DomInspectResult;
      result = { ...refreshed, scrolledIntoView: true };
    }

    // Also inspect loaded Electron child frames (works even for cross-origin comment iframes like Disqus/Giscus/IT之家!)
    if (includeIframes) {
      try {
        const subframes = (wc.mainFrame?.frames || []).filter(
          (f) => f && f !== wc.mainFrame && /^https?:\/\//i.test(f.url || '')
        );
        for (const frame of subframes.slice(0, 4)) {
          const subRes = (await Promise.race([
            frame.executeJavaScript(buildInspectScript(false, frame.url), true).catch(() => null),
            sleep(2500).then(() => null),
          ])) as DomInspectResult | null;
          if (!subRes) continue;
          const matchingIframeInfo = result.iframes.find(
            (i) => i.src && frame.url && (frame.url.includes(i.src.replace(/^\/\//, '')) || i.src.includes(frame.url))
          );
          if (matchingIframeInfo && !matchingIframeInfo.sampleText && subRes.matches[0]) {
            matchingIframeInfo.textLength = subRes.matches[0].textLength;
            matchingIframeInfo.sampleText = subRes.matches[0].textSample.slice(0, 200);
          }
          if (subRes.matches.length > 0 && result.matches.length < maxMatches + 3) {
            result.matchCount += subRes.matchCount;
            result.matches.push(...subRes.matches.slice(0, 3));
          }
        }
      } catch {
        // Ignore subframe errors
      }
    }

    return result;
  }

  async clearHighlights(): Promise<void> {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    await this.view.webContents
      .executeJavaScript(
        `(() => {
          document.querySelectorAll('[data-wh-hl]').forEach((el) => el.removeAttribute('data-wh-hl'));
          document.getElementById('__wh-highlight-style')?.remove();
          document.getElementById('__wh-highlight-badge')?.remove();
        })()`,
        true
      )
      .catch(() => {});
  }

  async runPreActions(preActions?: PluginPreAction[]): Promise<void> {
    if (!Array.isArray(preActions) || preActions.length === 0) return;
    const wc = this.getWebContents();

    for (const action of preActions) {
      if (action.type === 'wait_ms') {
        const ms = Math.min(15_000, Math.max(100, action.ms ?? 1000));
        await sleep(ms);
      } else if (action.type === 'scroll') {
        await this.smoothScroll(action.count ?? 2, false);
      } else if (action.type === 'wait_selector' && action.selector) {
        const timeout = Math.min(20_000, Math.max(1000, action.ms ?? 8000));
        const deadline = Date.now() + timeout;
        let found = false;
        const selJson = JSON.stringify(action.selector);
        while (Date.now() < deadline) {
          found = Boolean(
            await wc
              .executeJavaScript(
                `(() => { try { return Boolean(document.querySelector(${selJson})); } catch { return false; } })()`,
                true
              )
              .catch(() => false)
          );
          if (found) break;
          await sleep(250);
        }
        if (!found && !action.optional) {
          throw new Error(`等待前置元素超时：${action.selector}`);
        }
      } else if (action.type === 'click' && action.selector) {
        const selJson = JSON.stringify(action.selector);
        const clicked = Boolean(
          await wc
            .executeJavaScript(
              `(() => {
                try {
                  const el = document.querySelector(${selJson});
                  if (!el) return false;
                  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  el.click();
                  return true;
                } catch {
                  return false;
                }
              })()`,
              true
            )
            .catch(() => false)
        );
        if (!clicked && !action.optional) {
          throw new Error(`前置点击目标未找到：${action.selector}`);
        }
        await sleep(action.ms ?? 600);
      } else if (action.type === 'click_text' && (action.text || action.selector)) {
        const res = await this.clickByText(action.text || '', action.selector);
        if (!res.ok && !action.optional) {
          throw new Error(`前置按钮点击未找到：${action.text || action.selector}`);
        }
        if (action.ms) {
          await sleep(Math.min(10_000, Math.max(100, action.ms)));
        }
      } else if (action.type === 'type' && action.selector) {
        const selJson = JSON.stringify(action.selector);
        const textJson = JSON.stringify(action.text || '');
        const submitFlag = Boolean(action.submit);
        const filled = Boolean(
          await wc
            .executeJavaScript(
              `(() => {
                try {
                  const el = document.querySelector(${selJson});
                  if (!el) return false;
                  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  el.focus();
                  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                  if (setter) setter.call(el, ${textJson});
                  else el.value = ${textJson};
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                  el.dispatchEvent(new Event('change', { bubbles: true }));
                  if (${submitFlag}) {
                    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
                    el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
                    if (el.form && typeof el.form.requestSubmit === 'function') {
                      el.form.requestSubmit();
                    } else if (el.form && typeof el.form.submit === 'function') {
                      el.form.submit();
                    }
                  }
                  return true;
                } catch {
                  return false;
                }
              })()`,
              true
            )
            .catch(() => false)
        );
        if (!filled && !action.optional) {
          throw new Error(`前置输入目标未找到：${action.selector}`);
        }
        await sleep(action.ms ?? (submitFlag ? 1200 : 400));
      }
    }
  }

  /**
   * Chrome DevTools-grade interactive snapshot:
   * tags up to 75 high-value visible interactive elements with data-wh-uid="e1".."e75",
   * verifies exact DOM node uniqueness for stable selectors (no hidden-copy collisions),
   * and optionally scopes to viewport or a specific subtree rootSelector.
   */
  async takeInteractiveSnapshot(
    options: InteractiveSnapshotOptions = {}
  ): Promise<InteractivePageSnapshot> {

    const baseSnapshot = await this.inspectPage();
    const wc = this.getWebContents();
    const todayDate = formatLocalDateYMD(new Date());
    const scopeMode =
      options.scope === 'viewport' || options.scope === 'subtree' ? options.scope : 'full';
    const rootSelectorRaw =
      typeof options.rootSelector === 'string' ? options.rootSelector.trim() : '';

    const interactiveData = (await wc.executeJavaScript(
      `((scopeMode, rootSel) => {
        const IGNORE_CLASS_RE = /^(active|selected|current|hover|focus|open|opened|closed|show|shown|hide|hidden|visible|disabled|loading|loaded|first|last|odd|even|clearfix|ng-|v-|__wh|js-|is-|has-)/i;
        const HASH_CLASS_RE = /(^css-[a-z0-9]{4,}$|^sc-[a-z0-9]{5,}$|^_[a-z0-9]{6,}$|[0-9a-f]{7,}|\\[|\\]|\\/|:)/i;
        const EXPAND_RE = /(展开全文|展开摘要|查看完整|显示全部|阅读全文|更多摘要|展开|show\\s*more|read\\s*more|view\\s*more|expand|unfold)/i;

        function cssEscape(str) {
          if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
            return CSS.escape(str);
          }
          return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
        }

        function isVisible(el) {
          if (!el || !(el instanceof Element)) return false;
          const style = window.getComputedStyle(el);
          if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) {
            return false;
          }
          const rect = el.getBoundingClientRect();
          return rect.width >= 6 && rect.height >= 6;
        }

        function stableClasses(el) {
          if (!el || !el.classList) return [];
          return Array.from(el.classList)
            .filter((c) => c && c.length <= 36 && !IGNORE_CLASS_RE.test(c) && !HASH_CLASS_RE.test(c) && !/^[a-z]{1,2}-[0-9]+$/.test(c))
            .slice(0, 2);
        }

        function isStableId(id) {
          if (!id || id.length > 40) return false;
          if (/[0-9]{5,}/.test(id)) return false;
          if (/^(ember|react|vue|radix|mui|headlessui|rc-)/i.test(id)) return false;
          return /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(id);
        }

        function matchesUniquely(sel, targetEl) {
          try {
            const list = document.querySelectorAll(sel);
            return list.length === 1 && list[0] === targetEl;
          } catch {
            return false;
          }
        }

        function buildUniqueSelector(el) {
          const tag = el.tagName.toLowerCase();
          if (isStableId(el.id)) {
            const sel = '#' + cssEscape(el.id);
            if (matchesUniquely(sel, el)) return { selector: sel, unique: true };
          }
          const testId = el.getAttribute('data-testid') || el.getAttribute('data-qa');
          if (testId) {
            const attrName = el.getAttribute('data-testid') ? 'data-testid' : 'data-qa';
            const sel = tag + '[' + attrName + '="' + testId.replace(/"/g, '\\\\"') + '"]';
            if (matchesUniquely(sel, el)) return { selector: sel, unique: true };
          }
          const nameAttr = el.getAttribute('name');
          if (nameAttr && nameAttr.length <= 40) {
            const sel = tag + '[name="' + nameAttr.replace(/"/g, '\\\\"') + '"]';
            if (matchesUniquely(sel, el)) return { selector: sel, unique: true };
          }
          const placeholder = el.getAttribute('placeholder');
          if ((tag === 'input' || tag === 'textarea') && placeholder && placeholder.length <= 40) {
            const sel = tag + '[placeholder="' + placeholder.replace(/"/g, '\\\\"') + '"]';
            if (matchesUniquely(sel, el)) return { selector: sel, unique: true };
          }
          const aria = el.getAttribute('aria-label');
          if (aria && aria.length <= 36) {
            const sel = tag + '[aria-label="' + aria.replace(/"/g, '\\\\"') + '"]';
            if (matchesUniquely(sel, el)) return { selector: sel, unique: true };
          }
          if (tag === 'input' && el.getAttribute('type') === 'search') {
            const sel = 'input[type="search"]';
            if (matchesUniquely(sel, el)) return { selector: sel, unique: true };
          }
          const cls = stableClasses(el);
          if (cls.length > 0) {
            const sel = tag + '.' + cls.map(cssEscape).join('.');
            if (matchesUniquely(sel, el)) return { selector: sel, unique: true };
          }
          const parts = [];
          let cur = el;
          let depth = 0;
          while (cur && cur.nodeType === 1 && depth < 4) {
            const cTag = cur.tagName.toLowerCase();
            if (cTag === 'body' || cTag === 'html') break;
            if (isStableId(cur.id)) {
              parts.unshift('#' + cssEscape(cur.id));
              const joined = parts.join(' > ');
              if (matchesUniquely(joined, el)) return { selector: joined, unique: true };
            }
            const cCls = stableClasses(cur);
            let seg = cTag + (cCls.length ? '.' + cCls.map(cssEscape).join('.') : '');
            parts.unshift(seg);
            const candidate = parts.join(' > ');
            if (matchesUniquely(candidate, el)) return { selector: candidate, unique: true };
            // Try :nth-of-type disambiguation on current segment if parent exists
            if (cur.parentElement) {
              const sameTagSiblings = Array.from(cur.parentElement.children).filter((ch) => ch.tagName === cur.tagName);
              if (sameTagSiblings.length > 1) {
                const nthIdx = sameTagSiblings.indexOf(cur) + 1;
                if (nthIdx > 0) {
                  parts[0] = seg + ':nth-of-type(' + nthIdx + ')';
                  const nthCandidate = parts.join(' > ');
                  if (matchesUniquely(nthCandidate, el)) return { selector: nthCandidate, unique: true };
                }
              }
            }
            cur = cur.parentElement;
            depth++;
          }
          const fallbackSel = parts.join(' > ') || tag;
          return { selector: fallbackSel, unique: matchesUniquely(fallbackSel, el) };
        }

        function detectRegion(el) {
          if (el.closest('[role="dialog"], [aria-modal="true"], .modal')) return 'modal';
          if (el.closest('header, [role="banner"]')) return 'header';
          if (el.closest('nav, [role="navigation"], [role="tablist"], [class*="navbar"], [class*="nav-"], [class*="channel"], [class*="subnav"]')) return 'nav';
          if (el.closest('footer, [role="contentinfo"]')) return 'footer';
          if (el.closest('aside, [role="complementary"], [class*="sidebar"]')) return 'sidebar';
          return 'main';
        }

        // Clear stale uids & selector metadata
        document.querySelectorAll('[data-wh-uid]').forEach((el) => {
          el.removeAttribute('data-wh-uid');
          el.removeAttribute('data-wh-sel');
          el.removeAttribute('data-wh-sel-unique');
        });

        let scopeRoot = document;
        let scopeApplied = scopeMode;
        let subtreeBodyText = '';
        if (scopeMode === 'subtree' && rootSel) {
          try {
            const matchedRoot = document.querySelector(rootSel);
            if (matchedRoot) {
              scopeRoot = matchedRoot;
              scopeApplied = 'subtree:' + rootSel;
              subtreeBodyText = (matchedRoot.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 3200);
            } else {
              scopeApplied = 'full (root_selector未命中: ' + rootSel + ')';
            }
          } catch {
            scopeApplied = 'full (root_selector语法无效)';
          }
        }

        const rawNodes = Array.from(
          scopeRoot.querySelectorAll(
            'a[href], button, [role="button"], [role="tab"], [role="link"], [role="menuitem"], input:not([type="hidden"]), textarea, select, summary, [onclick], [class*="expand"], [class*="unfold"], [class*="toggle"]'
          )
        ).slice(0, 1600);

        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const scored = [];
        const seenEl = new Set();

        for (const el of rawNodes) {
          if (seenEl.has(el)) continue;
          if (el.id && el.id.startsWith('__wh-')) continue;
          if (!isVisible(el)) continue;
          const rect = el.getBoundingClientRect();
          if (scopeMode === 'viewport') {
            if (rect.bottom < -80 || rect.top > vh + 80 || rect.right < -40 || rect.left > vw + 40) {
              continue;
            }
          }
          seenEl.add(el);

          const tag = el.tagName.toLowerCase();
          const role =
            el.getAttribute('role') ||
            (tag === 'a' ? 'link' : tag === 'input' || tag === 'textarea' ? 'textbox' : tag === 'select' ? 'combobox' : 'button');
          const text = (
            el.innerText ||
            el.getAttribute('aria-label') ||
            el.getAttribute('title') ||
            el.getAttribute('placeholder') ||
            el.getAttribute('value') ||
            ''
          )
            .replace(/\\s+/g, ' ')
            .trim()
            .slice(0, 64);

          const isInput = tag === 'input' || tag === 'textarea' || tag === 'select';
          if (!isInput && !text) continue;

          const region = detectRegion(el);
          const isExpand =
            !isInput &&
            text.length <= 24 &&
            (EXPAND_RE.test(text) || /expand|unfold|show-?more/i.test(String(el.className || '')));

          let priority = 10;
          if (isExpand) priority += 120;
          if (isInput) priority += 90;
          if (region === 'header' || region === 'nav') priority += 75;
          if (region === 'modal') priority += 65;
          if (tag === 'button' || role === 'button' || role === 'tab') priority += 40;
          if (region === 'footer') priority -= 25;

          if (rect.top >= 0 && rect.top <= 900) priority += 20;
          if (tag === 'a' && text.length >= 2 && text.length <= 16) priority += 25;
          if (tag === 'a' && text.length > 26 && region === 'main') priority -= 15;

          const href =
            tag === 'a' && el.getAttribute('href') && !el.getAttribute('href').startsWith('javascript:')
              ? el.href || el.getAttribute('href')
              : undefined;

          scored.push({
            el,
            priority,
            isExpand,
            role,
            text: text || (el.getAttribute('placeholder') || el.getAttribute('name') || tag),
            href,
            region,
            tagName: tag,
            inputType: tag === 'input' ? (el.getAttribute('type') || 'text') : undefined,
          });
        }

        scored.sort((a, b) => b.priority - a.priority);

        const interactiveElements = [];
        const expandButtons = [];
        const seenDedup = new Set();
        let uidCounter = 1;

        for (const item of scored) {
          if (interactiveElements.length >= 75) break;
          const dedupKey = item.region + '|' + item.role + '|' + item.text + '|' + (item.href || '');
          if (seenDedup.has(dedupKey) && !item.isExpand) continue;
          seenDedup.add(dedupKey);

          const uid = 'e' + uidCounter++;
          const built = buildUniqueSelector(item.el);
          item.el.setAttribute('data-wh-uid', uid);
          item.el.setAttribute('data-wh-sel', built.selector);
          item.el.setAttribute('data-wh-sel-unique', built.unique ? '1' : '0');

          interactiveElements.push({
            uid,
            role: item.role,
            text: item.text,
            href: item.href,
            region: item.region,
            selector: built.selector,
            selectorUnique: built.unique,
            tagName: item.tagName,
            inputType: item.inputType,
          });

          if (item.isExpand) {
            expandButtons.push({
              uid,
              text: item.text,
              selector: built.selector,
            });
          }
        }

        return { interactiveElements, expandButtons, scopeApplied, subtreeBodyText };
      })(${JSON.stringify(scopeMode)}, ${JSON.stringify(rootSelectorRaw)})`,
      true
    )) as {
      interactiveElements: InteractiveElementInfo[];
      expandButtons: Array<{ uid: string; text: string; selector: string }>;
      scopeApplied?: string;
      subtreeBodyText?: string;
    };

    return {
      ...baseSnapshot,
      ...(interactiveData.subtreeBodyText ? { bodyTextSample: interactiveData.subtreeBodyText } : {}),
      todayDate,
      interactiveElements: interactiveData.interactiveElements || [],
      expandButtons: interactiveData.expandButtons || [],
      scopeApplied: interactiveData.scopeApplied || scopeMode,
    };
  }

  private async waitAfterInteractiveAction(
    wc: Electron.WebContents,
    urlBefore: string,
    navPromise: Promise<boolean>
  ): Promise<{ urlAfter: string; navigated: boolean; changedSnippet: string }> {
    const startedNav = await Promise.race([navPromise, sleep(750).then(() => false)]);
    if (startedNav) {
      await new Promise<void>((resolve) => {
        let settled = false;
        let settleTimer: ReturnType<typeof setTimeout> | null = null;
        let maxTimer: ReturnType<typeof setTimeout> | null = null;

        const done = () => {
          if (settled) return;
          settled = true;
          if (settleTimer) clearTimeout(settleTimer);
          if (maxTimer) clearTimeout(maxTimer);
          wc.removeListener('dom-ready', onDomReady);
          wc.removeListener('did-finish-load', onFinish);
          resolve();
        };
        const schedule = (ms: number) => {
          if (settleTimer) clearTimeout(settleTimer);
          settleTimer = setTimeout(done, ms);
        };
        const onDomReady = () => schedule(1200);
        const onFinish = () => schedule(300);

        maxTimer = setTimeout(done, 8_000);
        wc.on('dom-ready', onDomReady);
        wc.on('did-finish-load', onFinish);
        // For in-page SPA navigations that never re-fire dom-ready, settle quickly
        schedule(1200);
      });
    } else {
      await sleep(650);
    }

    const urlAfter = wc.getURL() || urlBefore;
    const navigated = urlAfter !== urlBefore;
    const changedSnippet = String(
      await wc
        .executeJavaScript(
          `(document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 420)`,
          true
        )
        .catch(() => '')
    );
    this.emitState();
    return { urlAfter, navigated, changedSnippet };
  }

  async clickByUid(uid: string): Promise<ClickActionResult> {

    const wc = this.getWebContents();
    const urlBefore = wc.getURL() || '';
    const uidJson = JSON.stringify(uid);

    let onNav: (() => void) | null = null;
    const navPromise = new Promise<boolean>((resolve) => {
      onNav = () => resolve(true);
      wc.once('did-navigate', onNav);
      wc.once('did-navigate-in-page', onNav);
    });

    try {
      const clickInfo = (await wc.executeJavaScript(
        `(() => {
          const el = document.querySelector('[data-wh-uid=' + ${uidJson} + ']');
          if (!el) return { ok: false, error: '未找到对应 uid 元素（页面可能已变化，请重新 take_snapshot）' };

          const tag = el.tagName.toLowerCase();
          const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 64);
          const stampedSel = el.getAttribute('data-wh-sel') || '';
          const stampedUnique = el.getAttribute('data-wh-sel-unique') === '1';
          const IGNORE_CLASS_RE = /^(active|selected|current|hover|focus|open|show|hide|__wh|is-|has-)/i;
          const HASH_CLASS_RE = /(^css-[a-z0-9]{4,}$|^sc-[a-z0-9]{5,}$|[0-9a-f]{7,}|\\[|\\]|\\/|:)/i;
          const classes = el.classList
            ? Array.from(el.classList).filter((c) => c && c.length <= 36 && !IGNORE_CLASS_RE.test(c) && !HASH_CLASS_RE.test(c)).slice(0, 2)
            : [];
          const fallbackSel = el.id && /^[a-zA-Z][a-zA-Z0-9_-]{0,36}$/.test(el.id)
            ? '#' + el.id
            : tag + (classes.length ? '.' + classes.join('.') : '');
          const selector = stampedSel || fallbackSel;
          let selectorUnique = stampedSel ? stampedUnique : false;
          if (!stampedSel && selector) {
            try {
              const ms = document.querySelectorAll(selector);
              selectorUnique = ms.length === 1 && ms[0] === el;
            } catch {}
          }

          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          const rectAfter = el.getBoundingClientRect();
          try {
            if (window.__cucAiVeilCtrl && typeof window.__cucAiVeilCtrl.moveCursor === 'function') {
              window.__cucAiVeilCtrl.moveCursor(
                rectAfter.left + rectAfter.width * 0.5,
                rectAfter.top + rectAfter.height * 0.5,
                text ? ('点击「' + text.slice(0, 12) + '」') : '正在点击控件',
                true
              );
            }
          } catch {}
          const prevOutline = el.style.outline;
          const prevOutlineOffset = el.style.outlineOffset;
          el.style.outline = '2px solid #0064FA';
          el.style.outlineOffset = '2px';
          setTimeout(() => {
            try {
              el.style.outline = prevOutline;
              el.style.outlineOffset = prevOutlineOffset;
            } catch {}
          }, 380);

          el.click();
          return { ok: true, clickedText: text, selector, selectorUnique };
        })()`,
        true
      )) as { ok: boolean; clickedText?: string; selector?: string; selectorUnique?: boolean; error?: string };

      if (!clickInfo.ok) {
        return {
          ok: false,
          clickedText: '',
          selector: '',
          selectorUnique: false,
          urlBefore,
          urlAfter: urlBefore,
          navigated: false,
          changedSnippet: '',
          error: clickInfo.error || '点击失败',
        };
      }

      const settled = await this.waitAfterInteractiveAction(wc, urlBefore, navPromise);
      return {
        ok: true,
        clickedText: clickInfo.clickedText || '',
        selector: clickInfo.selector || '',
        selectorUnique: Boolean(clickInfo.selectorUnique),
        urlBefore,
        ...settled,
      };
    } finally {
      if (onNav) {
        wc.removeListener('did-navigate', onNav);
        wc.removeListener('did-navigate-in-page', onNav);
      }
    }
  }

  async clickByText(text: string, selector?: string): Promise<ClickActionResult> {

    const wc = this.getWebContents();
    const urlBefore = wc.getURL() || '';
    const textJson = JSON.stringify((text || '').trim());
    const selJson = JSON.stringify((selector || '').trim());

    let onNav: (() => void) | null = null;
    const navPromise = new Promise<boolean>((resolve) => {
      onNav = () => resolve(true);
      wc.once('did-navigate', onNav);
      wc.once('did-navigate-in-page', onNav);
    });

    try {
      const clickInfo = (await wc.executeJavaScript(
        `(() => {
          const targetText = ${textJson}.toLowerCase();
          const targetSel = ${selJson};

          function isVisible(el) {
            if (!el || !(el instanceof Element)) return false;
            const style = window.getComputedStyle(el);
            if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }

          function getLabel(el) {
            return (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '')
              .replace(/\\s+/g, ' ')
              .trim();
          }

          let chosen = null;

          // 1. Try selector first (if text also given, prefer matching text inside selector matches)
          if (targetSel) {
            try {
              const matched = Array.from(document.querySelectorAll(targetSel)).filter(isVisible);
              if (targetText) {
                chosen =
                  matched.find((el) => getLabel(el).toLowerCase() === targetText) ||
                  matched.find((el) => getLabel(el).toLowerCase().includes(targetText)) ||
                  matched[0] ||
                  null;
              } else {
                chosen = matched[0] || null;
              }
            } catch {}
          }

          // 2. Fall back to searching visible clickable elements by exact then substring text
          if (!chosen && targetText) {
            const clickables = Array.from(
              document.querySelectorAll('a, button, [role="button"], [role="tab"], [role="menuitem"], summary, span[onclick], div[onclick], [class*="expand"], [class*="more"]')
            ).filter(isVisible);

            chosen =
              clickables.find((el) => getLabel(el).toLowerCase() === targetText) ||
              clickables.find((el) => {
                const lbl = getLabel(el).toLowerCase();
                return lbl.length <= 28 && lbl.includes(targetText);
              }) ||
              null;
          }

          if (!chosen) {
            return { ok: false, error: '未找到匹配的可点击元素: ' + (${textJson} || targetSel) };
          }

          chosen.scrollIntoView({ behavior: 'smooth', block: 'center' });
          const rectChosen = chosen.getBoundingClientRect();
          try {
            if (window.__cucAiVeilCtrl && typeof window.__cucAiVeilCtrl.moveCursor === 'function') {
              const lbl = getLabel(chosen).slice(0, 12);
              window.__cucAiVeilCtrl.moveCursor(
                rectChosen.left + rectChosen.width * 0.5,
                rectChosen.top + rectChosen.height * 0.5,
                lbl ? ('点击「' + lbl + '」') : '正在点击控件',
                true
              );
            }
          } catch {}
          const prevOutline = chosen.style.outline;
          chosen.style.outline = '2px solid #0064FA';
          setTimeout(() => { try { chosen.style.outline = prevOutline; } catch {} }, 350);
          chosen.click();
          return {
            ok: true,
            clickedText: getLabel(chosen).slice(0, 64),
            selector: targetSel || chosen.tagName.toLowerCase(),
          };
        })()`,
        true
      )) as { ok: boolean; clickedText?: string; selector?: string; error?: string };

      if (!clickInfo.ok) {
        return {
          ok: false,
          clickedText: '',
          selector: selector || '',
          urlBefore,
          urlAfter: urlBefore,
          navigated: false,
          changedSnippet: '',
          error: clickInfo.error || '未找到目标按钮',
        };
      }

      const settled = await this.waitAfterInteractiveAction(wc, urlBefore, navPromise);
      return {
        ok: true,
        clickedText: clickInfo.clickedText || text,
        selector: clickInfo.selector || selector || '',
        urlBefore,
        ...settled,
      };
    } finally {
      if (onNav) {
        wc.removeListener('did-navigate', onNav);
        wc.removeListener('did-navigate-in-page', onNav);
      }
    }
  }

  /**
   * Permission-free in-page visual coordinate click fallback (for non-CAPTCHA Canvas/icon/Shadow-DOM controls
   * visible in the page screenshot when no DOM interactive UID matches).
   * Coordinates are percentage of viewport (xPct: 0..100, yPct: 0..100) so zoom & Retina DPI stay invariant.
   */
  async clickAtPercent(
    xPct: number,
    yPct: number,
    label?: string
  ): Promise<ClickActionResult> {
    const wc = this.getWebContents();
    const urlBefore = wc.getURL() || '';
    const clampedX = Math.max(0.5, Math.min(99.5, Number(xPct) || 50));
    const clampedY = Math.max(0.5, Math.min(99.5, Number(yPct) || 50));

    let onNav: (() => void) | null = null;
    const navPromise = new Promise<boolean>((resolve) => {
      onNav = () => resolve(true);
      wc.once('did-navigate', onNav);
      wc.once('did-navigate-in-page', onNav);
    });

    try {
      const clickInfo = (await wc.executeJavaScript(
        `((xPct, yPct, fallbackLabel) => {
          const vw = window.innerWidth || document.documentElement.clientWidth || 1000;
          const vh = window.innerHeight || document.documentElement.clientHeight || 700;
          const cx = Math.max(1, Math.min(vw - 1, Math.round((vw * xPct) / 100)));
          const cy = Math.max(1, Math.min(vh - 1, Math.round((vh * yPct) / 100)));

          // Deep hit-test across open Shadow DOM and same-origin iframes
          let target = document.elementFromPoint(cx, cy);
          let doc = document;
          let localX = cx;
          let localY = cy;
          let guard = 0;
          while (target && guard < 8) {
            guard++;
            if (target.shadowRoot && typeof target.shadowRoot.elementFromPoint === 'function') {
              const inner = target.shadowRoot.elementFromPoint(localX, localY);
              if (inner && inner !== target) {
                target = inner;
                continue;
              }
            }
            if (target.tagName === 'IFRAME') {
              try {
                const r = target.getBoundingClientRect();
                const iDoc = target.contentDocument;
                if (iDoc && typeof iDoc.elementFromPoint === 'function') {
                  const ix = Math.round(localX - r.left);
                  const iy = Math.round(localY - r.top);
                  const inner = iDoc.elementFromPoint(ix, iy);
                  if (inner) {
                    doc = iDoc;
                    localX = ix;
                    localY = iy;
                    target = inner;
                    continue;
                  }
                }
              } catch {
                // Cross-origin iframe: click falls back cleanly on iframe element
              }
            }
            break;
          }

          if (!target) {
            return { ok: false, error: '目标视觉坐标处未命中可见网页元素' };
          }

          const interactive =
            target.closest &&
            target.closest('a, button, [role="button"], [role="tab"], [role="menuitem"], input, select, label, summary, [onclick]');
          const clickEl = interactive || target;

          // Subtle brief click ring feedback inside the page
          try {
            const ring = document.createElement('div');
            ring.style.cssText =
              'position:fixed;z-index:2147483647;pointer-events:none;width:24px;height:24px;border-radius:9999px;' +
              'border:2px solid #0064fa;background:rgba(0,100,250,0.16);transform:translate(-50%,-50%) scale(0.8);' +
              'transition:transform 280ms ease,opacity 280ms ease;left:' + cx + 'px;top:' + cy + 'px;';
            document.documentElement.appendChild(ring);
            requestAnimationFrame(() => {
              ring.style.transform = 'translate(-50%,-50%) scale(1.35)';
              ring.style.opacity = '0';
            });
            setTimeout(() => ring.remove(), 340);
          } catch {}

          const view = doc.defaultView || window;
          const common = {
            bubbles: true,
            cancelable: true,
            composed: true,
            view,
            clientX: localX,
            clientY: localY,
            button: 0,
            buttons: 1,
          };

          try {
            if (typeof PointerEvent === 'function') {
              clickEl.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerType: 'mouse', isPrimary: true }));
            }
            clickEl.dispatchEvent(new MouseEvent('mousedown', common));
            if (typeof clickEl.focus === 'function') clickEl.focus({ preventScroll: true });
            if (typeof PointerEvent === 'function') {
              clickEl.dispatchEvent(new PointerEvent('pointerup', { ...common, buttons: 0, pointerType: 'mouse', isPrimary: true }));
            }
            clickEl.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 }));
            clickEl.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0 }));
          } catch {
            if (typeof clickEl.click === 'function') clickEl.click();
          }

          const txt = (
            clickEl.innerText ||
            clickEl.getAttribute?.('aria-label') ||
            clickEl.getAttribute?.('title') ||
            fallbackLabel ||
            clickEl.tagName ||
            ''
          ).replace(/\\s+/g, ' ').trim().slice(0, 60);

          const tag = (clickEl.tagName || '').toLowerCase();
          const idPart = clickEl.id ? '#' + clickEl.id : '';
          return {
            ok: true,
            clickedText: txt || (tag + ' @ ' + xPct.toFixed(1) + '%,' + yPct.toFixed(1) + '%'),
            selector: tag + idPart,
          };
        })(${clampedX}, ${clampedY}, ${JSON.stringify(label || '')})`,
        true
      )) as { ok: boolean; clickedText?: string; selector?: string; error?: string };

      if (!clickInfo?.ok) {
        return {
          ok: false,
          clickedText: '',
          selector: '',
          urlBefore,
          urlAfter: urlBefore,
          navigated: false,
          changedSnippet: '',
          error: clickInfo?.error || '视觉坐标点击未命中目标元素',
        };
      }

      const settled = await this.waitAfterInteractiveAction(wc, urlBefore, navPromise);
      return {
        ok: true,
        clickedText: clickInfo.clickedText || label || `(${clampedX}%, ${clampedY}%)`,
        selector: clickInfo.selector || '',
        urlBefore,
        ...settled,
      };
    } finally {
      if (onNav) {
        wc.removeListener('did-navigate', onNav);
        wc.removeListener('did-navigate-in-page', onNav);
      }
    }
  }

  async fillByUid(uid: string, text: string, submit = true): Promise<FillActionResult> {

    const wc = this.getWebContents();
    const urlBefore = wc.getURL() || '';
    const uidJson = JSON.stringify(uid);
    const textJson = JSON.stringify(text);
    const submitFlag = Boolean(submit);

    let onNav: (() => void) | null = null;
    const navPromise = new Promise<boolean>((resolve) => {
      onNav = () => resolve(true);
      wc.once('did-navigate', onNav);
      wc.once('did-navigate-in-page', onNav);
    });

    try {
      const fillInfo = (await wc.executeJavaScript(
        `(() => {
          const el = document.querySelector('[data-wh-uid=' + ${uidJson} + ']');
          if (!el) return { ok: false, error: '未找到对应 uid 输入框' };
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          const rectFill = el.getBoundingClientRect();
          try {
            if (window.__cucAiVeilCtrl && typeof window.__cucAiVeilCtrl.moveCursor === 'function') {
              window.__cucAiVeilCtrl.moveCursor(
                rectFill.left + rectFill.width * 0.5,
                rectFill.top + rectFill.height * 0.5,
                '输入「' + String(${textJson}).slice(0, 12) + '」',
                true
              );
            }
          } catch {}
          el.focus();
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, ${textJson});
          else el.value = ${textJson};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));

          if (${submitFlag}) {
            el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            el.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            if (el.form && typeof el.form.requestSubmit === 'function') {
              el.form.requestSubmit();
            } else if (el.form && typeof el.form.submit === 'function') {
              el.form.submit();
            }
          }

          const tag = el.tagName.toLowerCase();
          const stampedSel = el.getAttribute('data-wh-sel') || '';
          const stampedUnique = el.getAttribute('data-wh-sel-unique') === '1';
          let selector = stampedSel;
          let selectorUnique = stampedSel ? stampedUnique : false;
          if (!selector) {
            const candidates = [];
            if (el.id && /^[a-zA-Z][a-zA-Z0-9_-]{0,38}$/.test(el.id)) candidates.push('#' + el.id);
            const nm = el.getAttribute('name');
            if (nm) candidates.push(tag + '[name="' + nm.replace(/"/g, '\\\\"') + '"]');
            const ph = el.getAttribute('placeholder');
            if (ph && ph.length <= 40) candidates.push(tag + '[placeholder="' + ph.replace(/"/g, '\\\\"') + '"]');
            const aria = el.getAttribute('aria-label');
            if (aria && aria.length <= 36) candidates.push(tag + '[aria-label="' + aria.replace(/"/g, '\\\\"') + '"]');
            if (tag === 'input' && el.getAttribute('type') === 'search') candidates.push('input[type="search"]');
            for (const cand of candidates) {
              try {
                const ms = document.querySelectorAll(cand);
                if (ms.length === 1 && ms[0] === el) {
                  selector = cand;
                  selectorUnique = true;
                  break;
                }
              } catch {}
            }
            if (!selector) selector = candidates[0] || tag;
          }
          return { ok: true, selector, selectorUnique };
        })()`,
        true
      )) as { ok: boolean; selector?: string; selectorUnique?: boolean; error?: string };

      if (!fillInfo.ok) {
        return {
          ok: false,
          selector: '',
          selectorUnique: false,
          urlBefore,
          urlAfter: urlBefore,
          navigated: false,
          error: fillInfo.error || '输入失败',
        };
      }

      const settled = await this.waitAfterInteractiveAction(wc, urlBefore, navPromise);
      return {
        ok: true,
        selector: fillInfo.selector || '',
        selectorUnique: Boolean(fillInfo.selectorUnique),
        urlBefore,
        urlAfter: settled.urlAfter,
        navigated: settled.navigated,
      };
    } finally {
      if (onNav) {
        wc.removeListener('did-navigate', onNav);
        wc.removeListener('did-navigate-in-page', onNav);
      }
    }
  }

  async scrollPage(
    direction: 'down' | 'up' = 'down',
    times = 2,
    selector?: string,
    toBottom = false
  ): Promise<{
    scrollY: number;
    scrollHeight: number;
    atBottom: boolean;
    scrolledTarget: string;
  }> {
    const steps = Math.max(1, Math.min(8, Math.floor(times)));
    const cleanSelector = typeof selector === 'string' && selector.trim() ? selector.trim() : '';

    const wc = this.getWebContents();
    const sign = direction === 'up' ? -1 : 1;
    const selJson = JSON.stringify(cleanSelector);

    const resolveTargetScript = `
      function findScrollTarget(explicitSel) {
        const isVis = (el) => {
          if (!el || !(el instanceof Element)) return false;
          const st = window.getComputedStyle(el);
          if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width >= 140 && r.height >= 120;
        };
        const canScroll = (el) => {
          if (!isVis(el)) return false;
          const st = window.getComputedStyle(el);
          return /(auto|scroll)/.test(st.overflowY || '') && el.scrollHeight > el.clientHeight + 16;
        };
        if (explicitSel) {
          try {
            const matched = document.querySelector(explicitSel);
            if (matched && matched.scrollHeight > matched.clientHeight + 8) {
              return { el: matched, label: explicitSel };
            }
          } catch {}
        }
        // Auto-detect any foreground modal/overlay (ARIA dialog OR position:fixed high-z panel) with inner scrollable container
        const overlayRoots = [];
        const ovSeen = new Set();
        document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"], [class*="modal" i], [class*="drawer" i], [class*="mask" i], body > div, #app > div, #root > div, #__next > div').forEach((el) => {
          if (ovSeen.has(el) || !isVis(el)) return;
          ovSeen.add(el);
          const st = window.getComputedStyle(el);
          const z = parseInt(st.zIndex || '0', 10) || 0;
          const r = el.getBoundingClientRect();
          const isOv =
            (st.position === 'fixed' && z >= 10 && r.height >= window.innerHeight * 0.35) ||
            el.tagName.toLowerCase() === 'dialog' ||
            el.getAttribute('role') === 'dialog' ||
            el.getAttribute('aria-modal') === 'true';
          if (isOv) overlayRoots.push({ el, z });
        });
        overlayRoots.sort((a, b) => b.z - a.z);
        for (const { el: root } of overlayRoots) {
          const inner = [root, ...Array.from(root.querySelectorAll('div, section, main, ul'))].filter(canScroll);
          if (inner.length > 0) {
            inner.sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight));
            const best = inner[0];
            const cls = best.classList ? Array.from(best.classList).filter((c) => c && c.length <= 32).slice(0, 2).join('.') : '';
            const label = best.id ? '#' + best.id : (cls ? best.tagName.toLowerCase() + '.' + cls : best.tagName.toLowerCase());
            return { el: best, label };
          }
        }
        return { el: null, label: 'window' };
      }
    `;

    if (toBottom) {
      const hops = 3;
      for (let h = 1; h <= hops; h++) {
        const ratio = h / hops;
        await wc
          .executeJavaScript(
            `(() => {
              ${resolveTargetScript}
              const target = findScrollTarget(${selJson});
              if (target.el) {
                const maxTop = Math.max(0, target.el.scrollHeight - target.el.clientHeight);
                target.el.scrollTo({ top: Math.round(maxTop * ${ratio}), behavior: 'smooth' });
                target.el.dispatchEvent(new Event('scroll'));
              } else {
                const maxTop = Math.max(0, (document.documentElement.scrollHeight || 0) - window.innerHeight);
                window.scrollTo({ top: Math.round(maxTop * ${ratio}), behavior: 'smooth' });
                window.dispatchEvent(new Event('scroll'));
              }
            })()`,
            true
          )
          .catch(() => null);
        await sleep(450);
      }
    } else {
      for (let i = 0; i < steps; i++) {
        await wc
          .executeJavaScript(
            `(() => {
              ${resolveTargetScript}
              const target = findScrollTarget(${selJson});
              if (target.el) {
                const delta = Math.max(240, Math.floor(target.el.clientHeight * 0.78)) * ${sign};
                target.el.scrollBy({ top: delta, behavior: 'smooth' });
                target.el.dispatchEvent(new Event('scroll'));
              } else {
                const delta = Math.max(320, Math.floor(window.innerHeight * 0.72)) * ${sign};
                window.scrollBy({ top: delta, behavior: 'smooth' });
                window.dispatchEvent(new Event('scroll'));
              }
            })()`,
            true
          )
          .catch(() => null);
        await sleep(randomBetween(400, 680));
      }
    }

    const pos = (await wc
      .executeJavaScript(
        `(() => {
          ${resolveTargetScript}
          const target = findScrollTarget(${selJson});
          if (target.el) {
            return {
              scrollY: Math.round(target.el.scrollTop || 0),
              scrollHeight: Math.round(target.el.scrollHeight || 0),
              atBottom: target.el.scrollTop + target.el.clientHeight >= (target.el.scrollHeight || 0) - 24,
              scrolledTarget: target.label
            };
          }
          return {
            scrollY: Math.round(window.scrollY || 0),
            scrollHeight: Math.round(document.documentElement.scrollHeight || 0),
            atBottom: window.scrollY + window.innerHeight >= (document.documentElement.scrollHeight || 0) - 40,
            scrolledTarget: 'window'
          };
        })()`,
        true
      )
      .catch(() => ({
        scrollY: 0,
        scrollHeight: 0,
        atBottom: false,
        scrolledTarget: cleanSelector || 'window',
      }))) as {
      scrollY: number;
      scrollHeight: number;
      atBottom: boolean;
      scrolledTarget: string;
    };
    return pos;
  }

  async executePaginationStep(
    pagination: PluginPaginationRule,
    prevCount: number
  ): Promise<PaginationStepResult> {
    if (pagination.type === 'none') {
      return { moved: false, reason: '当前规则为单页采集' };
    }


    const wc = this.getWebContents();
    const delayMs = randomBetween(pagination.delayMsMin || 1200, pagination.delayMsMax || 2500);
    await sleep(delayMs);

    if (pagination.type === 'scroll') {
      const beforeHeight = Number(
        await wc
          .executeJavaScript(`document.documentElement.scrollHeight || 0`, true)
          .catch(() => 0)
      );
      await this.smoothScroll(2, false);
      await wc
        .executeJavaScript(
          `window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });`,
          true
        )
        .catch(() => {});

      const deadline = Date.now() + 4500;
      while (Date.now() < deadline) {
        await sleep(450);
        const afterHeight = Number(
          await wc
            .executeJavaScript(`document.documentElement.scrollHeight || 0`, true)
            .catch(() => 0)
        );
        if (afterHeight > beforeHeight + 60) {
          await sleep(400);
          return { moved: true };
        }
      }
      return {
        moved: false,
        reason: prevCount > 0 ? '页面已滚动到底部，未加载更多新内容' : '滚动后未检测到新增内容',
      };
    }

    // Click pagination
    const nextSel = (pagination.nextSelector || '').trim();
    if (!nextSel) {
      return { moved: false, reason: '未配置下一页按钮选择器' };
    }

    const beforeState = (await wc
      .executeJavaScript(
        `(() => ({
          url: window.location.href,
          snippet: (document.body?.innerText || '').slice(0, 500),
          len: (document.body?.innerText || '').length
        }))()`,
        true
      )
      .catch(() => ({ url: wc.getURL(), snippet: '', len: 0 }))) as {
      url: string;
      snippet: string;
      len: number;
    };

    const selJson = JSON.stringify(nextSel);
    const clickCheck = (await wc
      .executeJavaScript(
        `(() => {
          try {
            const el = document.querySelector(${selJson});
            if (!el) return { found: false, reason: '未找到下一页按钮' };
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') {
              return { found: false, reason: '下一页按钮已隐藏' };
            }
            if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('disabled')) {
              return { found: false, reason: '下一页按钮已禁用（已到末页）' };
            }
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.click();
            return { found: true };
          } catch (e) {
            return { found: false, reason: '下一页选择器无效' };
          }
        })()`,
        true
      )
      .catch(() => ({ found: false, reason: '点击下一页失败' }))) as {
      found: boolean;
      reason?: string;
    };

    if (!clickCheck.found) {
      return { moved: false, reason: clickCheck.reason || '已到达最后一页' };
    }

    // Wait for either full navigation or SPA content update
    let navigated = false;
    const onStopLoading = () => {
      navigated = true;
    };
    wc.once('did-stop-loading', onStopLoading);

    const deadline = Date.now() + 10_000;
    try {
      while (Date.now() < deadline) {
        await sleep(350);
        if (navigated && !wc.isLoading()) {
          await sleep(650);
          return { moved: true };
        }
        const nowState = (await wc
          .executeJavaScript(
            `(() => ({
              url: window.location.href,
              snippet: (document.body?.innerText || '').slice(0, 500),
              len: (document.body?.innerText || '').length
            }))()`,
            true
          )
          .catch(() => null)) as { url: string; snippet: string; len: number } | null;
        if (
          nowState &&
          (nowState.url !== beforeState.url ||
            nowState.snippet !== beforeState.snippet ||
            Math.abs(nowState.len - beforeState.len) > 40)
        ) {
          if (!wc.isLoading()) {
            await sleep(650);
            return { moved: true };
          }
        }
      }
    } finally {
      wc.removeListener('did-stop-loading', onStopLoading);
    }

    return { moved: false, reason: '点击下一页后页面内容未发生变化' };
  }

  async setElementPicker(enabled: boolean): Promise<void> {
    this.pickerActive = Boolean(enabled);
    this.emitState();
    await this.applyElementPickerInPage(this.pickerActive);
  }

  private async applyElementPickerInPage(enabled: boolean): Promise<void> {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    const prefixJson = JSON.stringify(this.pickerPrefix);

    if (!enabled) {
      await this.view.webContents
        .executeJavaScript(
          `(() => {
            const ctrl = window.__whPickerController;
            if (ctrl && typeof ctrl.disable === 'function') {
              ctrl.disable();
            }
          })()`,
          true
        )
        .catch(() => {});
      return;
    }

    await this.view.webContents
      .executeJavaScript(
        `((prefix) => {
          if (window.__whPickerController && typeof window.__whPickerController.disable === 'function') {
            window.__whPickerController.disable();
          }

          const IGNORE_CLASS_RE = /^(active|selected|current|hover|focus|open|show|hide|hidden|__wh|is-|has-)/i;
          const HASH_CLASS_RE = /(^css-[a-z0-9]{4,}$|^sc-[a-z0-9]{5,}$|[0-9a-f]{7,}|\\[|\\]|\\/|:)/i;

          function cssEscape(str) {
            if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
              return CSS.escape(str);
            }
            return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
          }

          function stableClasses(el) {
            if (!el || !el.classList) return [];
            return Array.from(el.classList)
              .filter((c) => c && c.length <= 36 && !IGNORE_CLASS_RE.test(c) && !HASH_CLASS_RE.test(c))
              .slice(0, 2);
          }

          function computeSelector(el) {
            if (!el || !(el instanceof Element)) return '';
            const tag = el.tagName.toLowerCase();
            if (el.id && /^[a-zA-Z][a-zA-Z0-9_-]{0,36}$/.test(el.id) && !/[0-9]{5,}/.test(el.id)) {
              return '#' + cssEscape(el.id);
            }
            const classes = stableClasses(el);
            if (classes.length) {
              const sel = tag + '.' + classes.map(cssEscape).join('.');
              try {
                const count = document.querySelectorAll(sel).length;
                if (count >= 1 && count <= 80) return sel;
              } catch {}
            }
            const parts = [];
            let cur = el;
            let depth = 0;
            while (cur && cur.nodeType === 1 && depth < 4) {
              const cTag = cur.tagName.toLowerCase();
              if (cTag === 'body' || cTag === 'html') break;
              const cCls = stableClasses(cur);
              parts.unshift(cTag + (cCls.length ? '.' + cCls.map(cssEscape).join('.') : ''));
              cur = cur.parentElement;
              depth++;
            }
            return parts.join(' > ') || tag;
          }

          const box = document.createElement('div');
          box.id = '__wh-picker-box';
          Object.assign(box.style, {
            position: 'fixed',
            pointerEvents: 'none',
            zIndex: '2147483647',
            border: '2px solid #0064FA',
            background: 'rgba(0, 100, 250, 0.08)',
            borderRadius: '4px',
            transition: 'all 40ms ease-out',
            display: 'none',
          });

          const tip = document.createElement('div');
          tip.id = '__wh-picker-tip';
          Object.assign(tip.style, {
            position: 'fixed',
            pointerEvents: 'none',
            zIndex: '2147483647',
            background: '#1C1F23',
            color: '#FFFFFF',
            font: '500 11px/1.3 "SF Mono", Menlo, monospace',
            padding: '4px 8px',
            borderRadius: '4px',
            boxShadow: '0 4px 12px rgba(0, 0, 0, 0.16)',
            maxWidth: '340px',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            display: 'none',
          });

          (document.body || document.documentElement).appendChild(box);
          (document.body || document.documentElement).appendChild(tip);

          let lastTarget = null;

          const onMove = (e) => {
            const target = e.target;
            if (!(target instanceof Element) || target === box || target === tip) return;
            lastTarget = target;
            const r = target.getBoundingClientRect();
            box.style.display = 'block';
            box.style.left = r.left + 'px';
            box.style.top = r.top + 'px';
            box.style.width = r.width + 'px';
            box.style.height = r.height + 'px';

            const sel = computeSelector(target);
            tip.textContent = '点选采集: ' + sel;
            tip.style.display = 'block';
            tip.style.left = Math.max(8, Math.min(window.innerWidth - 350, r.left)) + 'px';
            tip.style.top = Math.max(8, r.top > 32 ? r.top - 28 : r.bottom + 6) + 'px';
          };

          const onClick = (e) => {
            const target = e.target instanceof Element ? e.target : lastTarget;
            if (!target) return;
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();

            const selector = computeSelector(target);
            const anchor = target.closest('a[href]');
            const img = target.tagName.toLowerCase() === 'img' ? target : target.querySelector('img');
            const payload = {
              selector,
              text: (target.innerText || target.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 140),
              tagName: target.tagName.toLowerCase(),
              href: anchor ? anchor.href : undefined,
              src: img ? (img.getAttribute('src') || img.src || undefined) : undefined,
            };
            const pickMsg = prefix + JSON.stringify(payload);
            window.__whEventQueue = Array.isArray(window.__whEventQueue) ? window.__whEventQueue : [];
            window.__whEventQueue.push(pickMsg);
            console.log(pickMsg);

            box.style.borderColor = '#3BB346';
            box.style.background = 'rgba(59, 179, 70, 0.12)';
            setTimeout(() => {
              box.style.borderColor = '#0064FA';
              box.style.background = 'rgba(0, 100, 250, 0.08)';
            }, 350);
          };

          document.addEventListener('mousemove', onMove, true);
          document.addEventListener('click', onClick, true);

          window.__whPickerController = {
            disable() {
              document.removeEventListener('mousemove', onMove, true);
              document.removeEventListener('click', onClick, true);
              box.remove();
              tip.remove();
              delete window.__whPickerController;
            },
          };
        })(${prefixJson})`,
        true
      )
      .catch(() => {});
  }

  async startRegionCapture(): Promise<void> {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    if (this.pickerActive) {
      await this.setElementPicker(false);
    }
    this.regionCaptureActive = true;
    await this.syncAiVeilTempHidden();
    this.view.webContents.focus();

    const prefixJson = JSON.stringify(REGION_CAPTURE_PREFIX);
    const cancelPrefixJson = JSON.stringify(REGION_CAPTURE_CANCEL_PREFIX);
    await this.view.webContents
      .executeJavaScript(
        `((prefix, cancelPrefix) => {
          if (window.__whRegionCaptureController && typeof window.__whRegionCaptureController.disable === 'function') {
            window.__whRegionCaptureController.disable();
          }

          const IGNORE_CLASS_RE = /^(active|selected|current|hover|focus|open|opened|closed|show|shown|hide|hidden|visible|disabled|loading|loaded|first|last|odd|even|clearfix|ng-|v-|__wh|js-|is-|has-)/i;
          const HASH_CLASS_RE = /(^css-[a-z0-9]{4,}$|^sc-[a-z0-9]{5,}$|^_[a-z0-9]{6,}$|[0-9a-f]{7,}|\\[|\\]|\\/|:)/i;

          function cssEscape(str) {
            if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
              return CSS.escape(str);
            }
            return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
          }

          function stableClasses(el) {
            if (!el || !el.classList) return [];
            const out = [];
            for (const cls of Array.from(el.classList)) {
              if (!cls || cls.length > 36) continue;
              if (IGNORE_CLASS_RE.test(cls)) continue;
              if (HASH_CLASS_RE.test(cls)) continue;
              if (/^[a-z]{1,2}-[0-9]+$/.test(cls)) continue;
              out.push(cls);
            }
            return out.slice(0, 2);
          }

          function isStableId(id) {
            if (!id || id.length > 40) return false;
            if (/[0-9]{5,}/.test(id)) return false;
            if (/^(ember|react|vue|radix|mui|headlessui|rc-)/i.test(id)) return false;
            return /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(id);
          }

          function computeSelector(el) {
            if (!el || !(el instanceof Element)) return '';
            const tag = el.tagName.toLowerCase();
            if (tag === 'body' || tag === 'html') return '';
            if (isStableId(el.id)) {
              const sel = '#' + cssEscape(el.id);
              try { if (document.querySelectorAll(sel).length >= 1) return sel; } catch {}
            }
            const classes = stableClasses(el);
            if (classes.length > 0) {
              return tag + '.' + classes.map(cssEscape).join('.');
            }
            const parent = el.parentElement;
            if (parent && parent.tagName) {
              const pTag = parent.tagName.toLowerCase();
              const pCls = stableClasses(parent);
              if (pCls.length > 0) {
                return pTag + '.' + pCls.map(cssEscape).join('.') + ' > ' + tag;
              }
              if (isStableId(parent.id)) {
                return '#' + cssEscape(parent.id) + ' > ' + tag;
              }
            }
            return tag;
          }

          function simplifyHtml(el, maxLen) {
            try {
              const clone = el.cloneNode(true);
              clone.querySelectorAll('script, style, svg, noscript, iframe, path, template').forEach((n) => n.remove());
              const keep = new Set(['class', 'id', 'href', 'src', 'title', 'alt', 'data-testid', 'rel', 'datetime']);
              const all = [clone, ...Array.from(clone.querySelectorAll('*'))];
              for (const node of all) {
                if (!(node instanceof Element)) continue;
                for (const attr of Array.from(node.attributes)) {
                  if (!keep.has(attr.name.toLowerCase())) {
                    node.removeAttribute(attr.name);
                  } else if (attr.value && attr.value.length > 140) {
                    node.setAttribute(attr.name, attr.value.slice(0, 140) + '...');
                  }
                }
              }
              const PRUNABLE_EMPTY = new Set(['div', 'span', 'i', 'b', 'em', 'strong', 'p', 'section', 'small']);
              for (let pass = 0; pass < 3; pass++) {
                let changed = false;
                const desc = Array.from(clone.querySelectorAll('*')).reverse();
                for (const node of desc) {
                  if (!node.parentNode) continue;
                  const tag = node.tagName.toLowerCase();
                  if (
                    PRUNABLE_EMPTY.has(tag) &&
                    !node.querySelector('img, a, time, input, video, audio') &&
                    !(node.textContent || '').replace(/[\\s\\u00A0\\u200B-\\u200D\\uFEFF]+/g, '')
                  ) {
                    node.remove();
                    changed = true;
                    continue;
                  }
                  if (
                    (tag === 'div' || tag === 'span') &&
                    node.attributes.length === 0 &&
                    node.children.length === 1 &&
                    Array.from(node.childNodes).every(
                      (cn) => cn.nodeType === 1 || !(cn.textContent || '').trim()
                    )
                  ) {
                    node.replaceWith(node.children[0]);
                    changed = true;
                  }
                }
                if (!changed) break;
              }
              const html = clone.outerHTML.replace(/\\s+/g, ' ').trim();
              return html.length > maxLen ? html.slice(0, maxLen) + '...' : html;
            } catch {
              return '';
            }
          }

          function collectRegionContext(rect) {
            const intersects = (r) => {
              if (!r || r.width <= 0 || r.height <= 0) return 0;
              const ix = Math.max(0, Math.min(r.right, rect.x + rect.width) - Math.max(r.left, rect.x));
              const iy = Math.max(0, Math.min(r.bottom, rect.y + rect.height) - Math.max(r.top, rect.y));
              return ix * iy;
            };

            const allNodes = Array.from(document.querySelectorAll('article, section, li, tr, div, p, a, h1, h2, h3, h4, span, img')).slice(0, 2600);
            const hitElements = [];
            const textSnippets = [];
            const seenTexts = new Set();

            for (const el of allNodes) {
              if (el.id && el.id.startsWith('__wh-')) continue;
              const style = window.getComputedStyle(el);
              if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) {
                continue;
              }
              const r = el.getBoundingClientRect();
              const overlap = intersects(r);
              if (overlap <= 0) continue;

              const elArea = Math.max(1, r.width * r.height);
              const boxArea = Math.max(1, rect.width * rect.height);
              const coverageOfEl = overlap / elArea;
              const coverageOfBox = overlap / boxArea;

              // Ignore huge outer wrappers covering far more than selection unless reasonable
              if (elArea > boxArea * 12 && !['article', 'li', 'tr'].includes(el.tagName.toLowerCase())) {
                continue;
              }

              hitElements.push({ el, overlap, coverageOfEl, coverageOfBox, area: elArea });

              if (coverageOfEl >= 0.35 && el.children.length <= 4) {
                const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
                if (txt.length >= 2 && txt.length <= 240 && !seenTexts.has(txt)) {
                  seenTexts.add(txt);
                  textSnippets.push(txt);
                }
              }
            }

            hitElements.sort((a, b) => (b.coverageOfEl * 2 + b.coverageOfBox) - (a.coverageOfEl * 2 + a.coverageOfBox));

            const matchedSelectors = [];
            const seenSel = new Set();
            for (const item of hitElements) {
              const sel = computeSelector(item.el);
              if (!sel || sel === 'div' || sel === 'span' || seenSel.has(sel)) continue;
              seenSel.add(sel);
              matchedSelectors.push(sel);
              if (matchedSelectors.length >= 12) break;
            }

            // Build candidateLists strictly grounded in elements intersecting the selected region
            const listGroups = new Map();
            for (const item of hitElements) {
              const tag = item.el.tagName.toLowerCase();
              if (!['tr', 'li', 'article', 'section', 'div', 'a'].includes(tag)) continue;
              const txt = (item.el.innerText || '').replace(/\\s+/g, ' ').trim();
              if (txt.length < 6) continue;
              const sel = computeSelector(item.el);
              if (!sel || sel === 'div' || sel === 'a' || sel === 'section') continue;
              if (!listGroups.has(sel)) {
                listGroups.set(sel, []);
              }
              listGroups.get(sel).push(item.el);
            }

            const candidateLists = [];
            for (const [sel, inRegionEls] of listGroups.entries()) {
              let pageNodes = [];
              try { pageNodes = Array.from(document.querySelectorAll(sel)); } catch { continue; }
              // Allow 1-item drag box if that card selector repeats >= 2 times on the page!
              if (pageNodes.length < 2 || pageNodes.length > 250) continue;
              const sampleNodes = inRegionEls.slice(0, 2);
              const avgLen =
                sampleNodes.reduce((acc, n) => acc + ((n.innerText || '').trim().length), 0) / sampleNodes.length;
              if (avgLen < 8) continue;

              const score =
                Math.min(inRegionEls.length, 10) * 18 +
                Math.min(pageNodes.length, 40) * 3 +
                Math.min(avgLen, 200) * 0.35 +
                (sampleNodes.some((n) => n.querySelector('a[href]') || n.tagName.toLowerCase() === 'a') ? 16 : 0);

              candidateLists.push({
                score,
                itemSelector: sel,
                count: pageNodes.length,
                sampleHtml: sampleNodes.map((n) => simplifyHtml(n, 820)).join('\\n'),
                sampleText: sampleNodes
                  .map((n) => (n.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 240))
                  .join(' | '),
              });
            }

            candidateLists.sort((a, b) => b.score - a.score);

            return {
              rect,
              pageUrl: window.location.href,
              pageTitle: document.title || '',
              sampleText: textSnippets.join(' | ').slice(0, 1400),
              matchedSelectors,
              candidateLists: candidateLists.slice(0, 6).map(({ score: _s, ...rest }) => rest),
            };
          }

          const overlay = document.createElement('div');
          overlay.id = '__wh-region-overlay';
          Object.assign(overlay.style, {
            position: 'fixed',
            inset: '0',
            zIndex: '2147483646',
            cursor: 'crosshair',
            background: 'rgba(28, 31, 35, 0.14)',
            userSelect: 'none',
          });

          const hint = document.createElement('div');
          hint.id = '__wh-region-hint';
          hint.textContent = '拖拽框选目标区域 · 按 Esc 取消';
          Object.assign(hint.style, {
            position: 'fixed',
            top: '14px',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: '2147483647',
            background: 'rgba(28, 31, 35, 0.88)',
            color: '#FFFFFF',
            padding: '6px 14px',
            borderRadius: '6px',
            font: '500 12px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
            boxShadow: '0 4px 12px rgba(0,0,0,0.18)',
            pointerEvents: 'none',
          });

          const selBox = document.createElement('div');
          selBox.id = '__wh-region-box';
          Object.assign(selBox.style, {
            position: 'fixed',
            zIndex: '2147483647',
            border: '2px solid #0064FA',
            background: 'rgba(0, 100, 250, 0.12)',
            borderRadius: '3px',
            pointerEvents: 'none',
            display: 'none',
          });

          const dimLabel = document.createElement('div');
          dimLabel.id = '__wh-region-dim';
          Object.assign(dimLabel.style, {
            position: 'fixed',
            zIndex: '2147483647',
            background: '#0064FA',
            color: '#FFFFFF',
            padding: '2px 6px',
            borderRadius: '4px',
            font: '500 11px/1.3 "SF Mono", Menlo, monospace',
            pointerEvents: 'none',
            display: 'none',
          });

          (document.body || document.documentElement).appendChild(overlay);
          (document.body || document.documentElement).appendChild(hint);
          (document.body || document.documentElement).appendChild(selBox);
          (document.body || document.documentElement).appendChild(dimLabel);

          let dragging = false;
          let startX = 0;
          let startY = 0;

          const cleanup = () => {
            overlay.removeEventListener('mousedown', onMouseDown, true);
            window.removeEventListener('mousemove', onMouseMove, true);
            window.removeEventListener('mouseup', onMouseUp, true);
            window.removeEventListener('keydown', onKeyDown, true);
            overlay.remove();
            hint.remove();
            selBox.remove();
            dimLabel.remove();
            delete window.__whRegionCaptureController;
          };

          const onMouseDown = (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            dragging = true;
            startX = e.clientX;
            startY = e.clientY;
            selBox.style.display = 'block';
            selBox.style.left = startX + 'px';
            selBox.style.top = startY + 'px';
            selBox.style.width = '0px';
            selBox.style.height = '0px';
            dimLabel.style.display = 'none';
          };

          const onMouseMove = (e) => {
            if (!dragging) return;
            e.preventDefault();
            const curX = Math.max(0, Math.min(window.innerWidth, e.clientX));
            const curY = Math.max(0, Math.min(window.innerHeight, e.clientY));
            const x = Math.min(startX, curX);
            const y = Math.min(startY, curY);
            const w = Math.abs(curX - startX);
            const h = Math.abs(curY - startY);
            selBox.style.left = x + 'px';
            selBox.style.top = y + 'px';
            selBox.style.width = w + 'px';
            selBox.style.height = h + 'px';
            if (w >= 16 && h >= 16) {
              dimLabel.textContent = Math.round(w) + ' × ' + Math.round(h);
              dimLabel.style.display = 'block';
              dimLabel.style.left = x + 'px';
              dimLabel.style.top = Math.max(8, y > 26 ? y - 24 : y + h + 6) + 'px';
            }
          };

          const onMouseUp = (e) => {
            if (!dragging) return;
            dragging = false;
            e.preventDefault();
            e.stopPropagation();
            const curX = Math.max(0, Math.min(window.innerWidth, e.clientX));
            const curY = Math.max(0, Math.min(window.innerHeight, e.clientY));
            const rect = {
              x: Math.round(Math.min(startX, curX)),
              y: Math.round(Math.min(startY, curY)),
              width: Math.round(Math.abs(curX - startX)),
              height: Math.round(Math.abs(curY - startY)),
            };
            if (rect.width < 16 || rect.height < 16) {
              selBox.style.display = 'none';
              dimLabel.style.display = 'none';
              return;
            }
            cleanup();
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                const ctx = collectRegionContext(rect);
                const regMsg = prefix + JSON.stringify(ctx);
                window.__whEventQueue = Array.isArray(window.__whEventQueue) ? window.__whEventQueue : [];
                window.__whEventQueue.push(regMsg);
                console.info(regMsg);
              });
            });
          };

          const onKeyDown = (e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              cleanup();
              try {
                if (window.__cucAiVeilCtrl && typeof window.__cucAiVeilCtrl.setTempHidden === 'function') {
                  window.__cucAiVeilCtrl.setTempHidden(false);
                }
                const cancelMsg = cancelPrefix + '1';
                window.__whEventQueue = Array.isArray(window.__whEventQueue) ? window.__whEventQueue : [];
                window.__whEventQueue.push(cancelMsg);
                console.info(cancelMsg);
              } catch {}
            }
          };

          overlay.addEventListener('mousedown', onMouseDown, true);
          window.addEventListener('mousemove', onMouseMove, true);
          window.addEventListener('mouseup', onMouseUp, true);
          window.addEventListener('keydown', onKeyDown, true);

          window.__whRegionCaptureController = {
            disable: cleanup,
          };
        })(${prefixJson}, ${cancelPrefixJson})`,
        true
      )
      .catch(() => {});
  }

  async cancelRegionCapture(): Promise<void> {
    this.regionCaptureActive = false;
    if (!this.view || this.view.webContents.isDestroyed()) return;
    await this.view.webContents
      .executeJavaScript(
        `(() => {
          const ctrl = window.__whRegionCaptureController;
          if (ctrl && typeof ctrl.disable === 'function') {
            ctrl.disable();
          }
        })()`,
        true
      )
      .catch(() => {});
    await this.syncAiVeilTempHidden();
  }

  /**
   * Wait until at least one visible node matching `selector` appears in the DOM.
   */
  async waitForSelector(
    selector: string,
    timeoutMs = 6000
  ): Promise<{ ok: boolean; matchedCount: number; waitedMs: number }> {
    const wc = this.getWebContents();
    const sel = String(selector || '').trim();
    if (!sel) return { ok: false, matchedCount: 0, waitedMs: 0 };
    const started = Date.now();
    const deadline = started + Math.min(15_000, Math.max(400, timeoutMs));
    const selJson = JSON.stringify(sel);
    while (Date.now() < deadline) {
      const count = Number(
        await wc
          .executeJavaScript(
            `(() => {
              try {
                const nodes = Array.from(document.querySelectorAll(${selJson}));
                let vis = 0;
                for (const n of nodes) {
                  const st = window.getComputedStyle(n);
                  const r = n.getBoundingClientRect();
                  if (st && st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0) vis++;
                }
                return vis > 0 ? vis : nodes.length;
              } catch {
                return 0;
              }
            })()`,
            true
          )
          .catch(() => 0)
      );
      if (count > 0) {
        return { ok: true, matchedCount: count, waitedMs: Date.now() - started };
      }
      await sleep(220);
    }
    return { ok: false, matchedCount: 0, waitedMs: Date.now() - started };
  }

  /**
   * Fill an input directly by CSS selector (used inside batched page sequences when no prior uid exists).
   */
  async fillBySelector(selector: string, text: string, submit = true): Promise<FillActionResult> {
    const wc = this.getWebContents();
    const urlBefore = wc.getURL() || '';
    const selJson = JSON.stringify(selector);
    const textJson = JSON.stringify(text);
    const submitFlag = Boolean(submit);

    let onNav: (() => void) | null = null;
    const navPromise = new Promise<boolean>((resolve) => {
      onNav = () => resolve(true);
      wc.once('did-navigate', onNav);
      wc.once('did-navigate-in-page', onNav);
    });

    try {
      const fillInfo = (await wc.executeJavaScript(
        `(() => {
          let matches = [];
          try { matches = Array.from(document.querySelectorAll(${selJson})); } catch {}
          const isVisible = (n) => {
            if (!n) return false;
            const st = window.getComputedStyle(n);
            const r = n.getBoundingClientRect();
            return st && st.display !== 'none' && st.visibility !== 'hidden' && r.width >= 6 && r.height >= 6;
          };
          const el = matches.find(isVisible) || matches[0];
          if (!el) return { ok: false, error: '未找到匹配选择器的输入框: ' + ${selJson} };
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          const rectFill = el.getBoundingClientRect();
          try {
            if (window.__cucAiVeilCtrl && typeof window.__cucAiVeilCtrl.moveCursor === 'function') {
              window.__cucAiVeilCtrl.moveCursor(
                rectFill.left + rectFill.width * 0.5,
                rectFill.top + rectFill.height * 0.5,
                '输入「' + String(${textJson}).slice(0, 12) + '」',
                true
              );
            }
          } catch {}
          el.focus();
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, ${textJson});
          else el.value = ${textJson};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          if (${submitFlag}) {
            el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            el.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            if (el.form && typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
            else if (el.form && typeof el.form.submit === 'function') el.form.submit();
          }
          return { ok: true, selector: ${selJson}, selectorUnique: matches.length === 1 && matches[0] === el };
        })()`,
        true
      )) as { ok: boolean; selector?: string; selectorUnique?: boolean; error?: string };

      if (!fillInfo.ok) {
        return {
          ok: false,
          selector,
          selectorUnique: false,
          urlBefore,
          urlAfter: urlBefore,
          navigated: false,
          error: fillInfo.error || '输入失败',
        };
      }
      const settled = await this.waitAfterInteractiveAction(wc, urlBefore, navPromise);
      return {
        ok: true,
        selector: fillInfo.selector || selector,
        selectorUnique: Boolean(fillInfo.selectorUnique),
        urlBefore,
        urlAfter: settled.urlAfter,
        navigated: settled.navigated,
      };
    } finally {
      if (onNav) {
        wc.removeListener('did-navigate', onNav);
        wc.removeListener('did-navigate-in-page', onNav);
      }
    }
  }

  /**
   * Controlled multi-step page action chain (inspired by ego-browser batch rounds):
   * executes up to 6 atomic browser steps in a single LLM turn, automatically stops on failure
   * or stale-uid after navigation, records verified PluginPreActions, and returns a fresh snapshot.
   */
  async runPageSequence(
    rawSteps: PageSequenceStep[],
    options: {
      returnSnapshot?: boolean;
      snapshotOptions?: InteractiveSnapshotOptions;
      recordPreActions?: boolean;
    } = {}
  ): Promise<PageSequenceResult> {
    const steps = Array.isArray(rawSteps) ? rawSteps.slice(0, 6) : [];
    const recordFlag = options.recordPreActions !== false;
    const stepResults: PageSequenceStepResult[] = [];
    const recordedPreActions: PluginPreAction[] = [];
    let navigatedAny = false;
    let uidsStale = false;
    let stoppedEarly = false;
    let stopReason: string | undefined;

    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      if (!step || typeof step !== 'object') continue;

      if (
        uidsStale &&
        ((step.action === 'click' && step.uid && !step.text && !step.selector) ||
          (step.action === 'fill' && step.uid && !step.selector))
      ) {
        stoppedEarly = true;
        stopReason = '前序步骤已触发页面跳转，旧页面 uid 已失效；已提前停止并返回最新页面快照供下一步使用。';
        stepResults.push({
          index: i,
          action: step.action,
          ok: false,
          detail: '跳过（页面已跳转，旧 uid 失效）',
          error: stopReason,
        });
        break;
      }

      try {
        if (step.action === 'navigate') {
          const targetUrl = String(step.url || '').trim();
          await this.navigate(targetUrl);
          const landedUrl = this.getCurrentUrl() || targetUrl;
          const landedTitle = this.getCurrentTitle();
          navigatedAny = true;
          uidsStale = true;
          stepResults.push({
            index: i,
            action: 'navigate',
            ok: true,
            detail: `已打开 ${landedTitle || landedUrl}`,
            navigated: true,
            urlAfter: landedUrl,
          });
        } else if (step.action === 'fill') {
          const val = String(step.text || '');
          const submit = step.submit !== false;
          const res = step.uid
            ? await this.fillByUid(step.uid, val, submit)
            : step.selector
              ? await this.fillBySelector(step.selector, val, submit)
              : {
                  ok: false,
                  selector: '',
                  selectorUnique: false,
                  urlBefore: this.getCurrentUrl(),
                  urlAfter: this.getCurrentUrl(),
                  navigated: false,
                  error: 'fill 步骤必须提供 uid 或 selector',
                };
          if (res.ok) {
            if (res.navigated) {
              navigatedAny = true;
              uidsStale = true;
            }
            if (recordFlag && res.selector && res.selectorUnique !== false) {
              recordedPreActions.push({
                type: 'type',
                selector: res.selector,
                text: val,
                submit,
                ms: submit ? 1500 : 500,
                optional: true,
              });
            }
            stepResults.push({
              index: i,
              action: 'fill',
              ok: true,
              detail: `已输入「${val.slice(0, 24)}」${submit ? '并提交' : ''}`,
              navigated: res.navigated,
              urlAfter: res.urlAfter,
            });
          } else {
            stoppedEarly = true;
            stopReason = res.error || '输入失败';
            stepResults.push({
              index: i,
              action: 'fill',
              ok: false,
              detail: stopReason,
              error: stopReason,
            });
            break;
          }
        } else if (step.action === 'click') {
          const res = step.uid
            ? await this.clickByUid(step.uid)
            : await this.clickByText(String(step.text || step.label || ''), step.selector);
          if (res.ok) {
            if (res.navigated) {
              navigatedAny = true;
              uidsStale = true;
            }
            const btnText = res.clickedText || step.text || step.label || '';
            if (recordFlag && (btnText || (res.selector && res.selectorUnique))) {
              recordedPreActions.push({
                type: 'click_text',
                text: btnText || undefined,
                // Only store CSS selector when provably unique (prevents colliding with hidden/sibling tabs)
                selector: res.selector && res.selectorUnique ? res.selector : undefined,
                optional: true,
              });
            }
            stepResults.push({
              index: i,
              action: 'click',
              ok: true,
              detail: `已点击「${btnText.slice(0, 28) || step.uid || step.selector}」`,
              navigated: res.navigated,
              urlAfter: res.urlAfter,
            });
          } else {
            stoppedEarly = true;
            stopReason = res.error || '点击未命中';
            stepResults.push({
              index: i,
              action: 'click',
              ok: false,
              detail: stopReason,
              error: stopReason,
            });
            break;
          }
        } else if (step.action === 'scroll') {
          const dir = step.direction === 'up' ? 'up' : 'down';
          const times = typeof step.times === 'number' ? Math.min(6, Math.max(1, step.times)) : 2;
          const pos = await this.scrollPage(dir, times, step.selector, Boolean(step.to_bottom));
          stepResults.push({
            index: i,
            action: 'scroll',
            ok: true,
            detail: `已${step.to_bottom ? '滚到底部' : dir === 'up' ? '向上滚动' : '向下滚动'} (${pos.scrollY}/${pos.scrollHeight})`,
          });
        } else if (step.action === 'wait_selector') {
          const w = await this.waitForSelector(step.selector, step.timeout_ms ?? 5000);
          stepResults.push({
            index: i,
            action: 'wait_selector',
            ok: w.ok,
            detail: w.ok
              ? `元素已就绪 (${w.matchedCount} 处, ${w.waitedMs}ms)`
              : `等待超时 (${step.selector})`,
            ...(w.ok ? {} : { error: `等待超时: ${step.selector}` }),
          });
          if (!w.ok) {
            stoppedEarly = true;
            stopReason = `等待元素超时: ${step.selector}`;
            break;
          }
        } else if (step.action === 'wait_ms') {
          const ms = Math.min(6000, Math.max(150, Number(step.ms) || 800));
          await sleep(ms);
          stepResults.push({
            index: i,
            action: 'wait_ms',
            ok: true,
            detail: `等待 ${ms}ms`,
          });
        }
      } catch (err) {
        stoppedEarly = true;
        stopReason = err instanceof Error ? err.message : String(err);
        stepResults.push({
          index: i,
          action: step.action,
          ok: false,
          detail: stopReason,
          error: stopReason,
        });
        break;
      }
    }

    const completedSteps = stepResults.filter((r) => r.ok).length;
    const snapshot =
      options.returnSnapshot !== false
        ? await this.takeInteractiveSnapshot(options.snapshotOptions)
        : undefined;

    return {
      ok: !stoppedEarly && completedSteps === steps.length,
      completedSteps,
      totalSteps: steps.length,
      stoppedEarly,
      stopReason,
      urlAfter: snapshot?.url || this.getCurrentUrl(),
      titleAfter: snapshot?.title || this.getCurrentTitle(),
      navigatedAny,
      stepResults,
      recordedPreActions,
      snapshot,
    };
  }

  /**
   * Live DOM selector uniqueness & accuracy audit for 0-Token plugin distillation.
   * Inspired by ego-browser's stable locator discipline:
   * - Verifies itemSelector matches visible items on the current page (same site only)
   * - Verifies field extraction hit rates inside matched items
   * - Detects ambiguous / hidden-duplicate preAction selectors and downgrades unsafe CSS selectors
   *   on click_text actions so replay never clicks a hidden mobile drawer copy!
   */
  async auditPluginSelectors(plugin: WebHarvesterPlugin): Promise<PluginSelectorAuditResult> {
    const cloned: WebHarvesterPlugin = JSON.parse(JSON.stringify(plugin)) as WebHarvesterPlugin;
    const currentUrl = this.getCurrentUrl();
    if (!currentUrl || !plugin.defaultUrl || !isSameSiteUrl(currentUrl, plugin.defaultUrl)) {
      return {
        audited: false,
        reason: '当前浏览器不在插件目标站点，跳过实时 DOM 唯一性校验',
        sanitizedPlugin: cloned,
        itemCount: 0,
        visibleItemCount: 0,
        fieldHitRates: {},
        fixedPreActions: 0,
        warnings: [],
      };
    }

    try {
      const wc = this.getWebContents();
      const payload = {
        pageType: cloned.extract.pageType,
        itemSelector: cloned.extract.itemSelector || '',
        fields: (cloned.extract.fields || []).map((f) => ({
          key: f.key,
          selector: f.selector || '',
          attr: f.attr || 'text',
        })),
        preActions: (cloned.preActions || []).map((a) => ({
          type: a.type,
          selector: a.selector || '',
          text: a.text || '',
        })),
      };

      const raw = (await wc.executeJavaScript(
        `((cfg) => {
          function isVisible(el) {
            if (!el || !(el instanceof Element)) return false;
            const st = window.getComputedStyle(el);
            if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }

          let itemCount = 0;
          let visibleItemCount = 0;
          const fieldHitRates = {};
          const warnings = [];

          if (cfg.pageType === 'list' && cfg.itemSelector) {
            try {
              const items = Array.from(document.querySelectorAll(cfg.itemSelector));
              itemCount = items.length;
              const visItems = items.filter(isVisible);
              visibleItemCount = visItems.length;
              const sample = (visItems.length > 0 ? visItems : items).slice(0, 6);
              if (sample.length === 0) {
                warnings.push('列表选择器当前页未命中元素: ' + cfg.itemSelector);
              } else {
                for (const f of cfg.fields) {
                  let hits = 0;
                  for (const it of sample) {
                    let target = it;
                    if (f.selector && f.selector !== ':scope' && f.selector !== '.') {
                      try { target = it.querySelector(f.selector); } catch { target = null; }
                    }
                    if (!target) continue;
                    const v = f.attr === 'href'
                      ? (target.getAttribute('href') || target.href || '')
                      : f.attr === 'src'
                        ? (target.getAttribute('src') || target.src || '')
                        : (target.innerText || target.textContent || '').trim();
                    if (v) hits++;
                  }
                  fieldHitRates[f.key] = hits + '/' + sample.length;
                  if (hits === 0) {
                    warnings.push('字段「' + f.key + '」当前样本命中 0/' + sample.length + ' (' + (f.selector || ':scope') + ')');
                  }
                }
              }
            } catch {
              warnings.push('列表选择器语法无效: ' + cfg.itemSelector);
            }
          }

          const preActionIssues = [];
          cfg.preActions.forEach((act, idx) => {
            if (!act.selector) return;
            if (act.type === 'wait_selector') return;
            try {
              const all = Array.from(document.querySelectorAll(act.selector));
              const vis = all.filter(isVisible);
              if (all.length > 1) {
                preActionIssues.push({ idx, kind: 'ambiguous', total: all.length, visible: vis.length });
              } else if (all.length === 1 && vis.length === 0) {
                preActionIssues.push({ idx, kind: 'hidden_only', total: 1, visible: 0 });
              }
            } catch {
              preActionIssues.push({ idx, kind: 'invalid', total: 0, visible: 0 });
            }
          });

          return { itemCount, visibleItemCount, fieldHitRates, warnings, preActionIssues };
        })(${JSON.stringify(payload)})`,
        true
      )) as {
        itemCount: number;
        visibleItemCount: number;
        fieldHitRates: Record<string, string>;
        warnings: string[];
        preActionIssues: Array<{ idx: number; kind: string; total: number; visible: number }>;
      };

      let fixedPreActions = 0;
      const warnings = [...(raw.warnings || [])];
      if (Array.isArray(cloned.preActions) && Array.isArray(raw.preActionIssues)) {
        for (const issue of raw.preActionIssues) {
          const act = cloned.preActions[issue.idx];
          if (!act) continue;
          if (act.type === 'click_text' && act.text && act.selector) {
            // Drop ambiguous/hidden CSS selector so replay safely matches the visible button by text
            delete act.selector;
            fixedPreActions += 1;
            warnings.push(
              `已清理不唯一前置点击选择器（命中 ${issue.total} 处），保留按按钮文本「${act.text}」精准匹配`
            );
          } else if (issue.kind === 'invalid') {
            delete act.selector;
            fixedPreActions += 1;
          } else if (issue.kind === 'ambiguous') {
            warnings.push(
              `前置动作 ${act.type} 选择器「${act.selector}」在当前页命中 ${issue.total} 处（可见 ${issue.visible} 处）`
            );
          }
        }
      }

      return {
        audited: true,
        sanitizedPlugin: cloned,
        itemCount: raw.itemCount || 0,
        visibleItemCount: raw.visibleItemCount || 0,
        fieldHitRates: raw.fieldHitRates || {},
        fixedPreActions,
        warnings,
      };
    } catch (err) {
      return {
        audited: false,
        reason: err instanceof Error ? err.message : String(err),
        sanitizedPlugin: cloned,
        itemCount: 0,
        visibleItemCount: 0,
        fieldHitRates: {},
        fixedPreActions: 0,
        warnings: [],
      };
    }
  }

  private async handleRegionCaptured(regionContext: RegionDomContext): Promise<void> {
    if (!this.view || this.view.webContents.isDestroyed()) {
      this.regionCaptureActive = false;
      return;
    }
    // Brief wait for compositor frame after overlay teardown
    await sleep(45);
    const wc = this.view.webContents;
    if (wc.isDestroyed()) {
      this.regionCaptureActive = false;
      return;
    }

    try {
      const r = regionContext.rect;
      const cropRect = {
        x: Math.max(0, Math.round(r.x)),
        y: Math.max(0, Math.round(r.y)),
        width: Math.max(16, Math.round(r.width)),
        height: Math.max(16, Math.round(r.height)),
      };

      let image = await wc.capturePage(cropRect);
      if (image.isEmpty()) {
        image = await wc.capturePage();
      }
      if (image.isEmpty()) return;

      const size = image.getSize();
      const target =
        size.width > 1100 ? image.resize({ width: 1100, quality: 'good' }) : image;
      const jpegBuf = target.toJPEG(82);
      if (!jpegBuf || jpegBuf.length === 0) return;

      const attachment: ChatImageAttachment = {
        id: crypto.randomUUID(),
        dataUrl: `data:image/jpeg;base64,${jpegBuf.toString('base64')}`,
        label: `网页框选 (${cropRect.width}×${cropRect.height})`,
        source: 'region_crop',
        regionContext,
      };

      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.send(IPC_CHANNELS.BROWSER_REGION_CAPTURED, attachment);
      }
    } catch {
      // Ignore transient capture failure
    } finally {
      this.regionCaptureActive = false;
      await this.syncAiVeilTempHidden();
    }
  }
}

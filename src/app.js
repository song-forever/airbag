import { Mp4PreRoll } from './mp4-preroll.js?v=0.15.0';
import { clipDuration, selectReviewFrames } from './frame-sampling.js?v=0.17.0';
import { prepareAnalysisFrames } from './analysis-preparation.js?v=0.17.0';
import { createAnalysisPersonDetector } from './analysis-person-detector.js?v=0.17.0';
import { getTrainingContext, normalizeJumpIntent } from './training-context.js?v=0.17.0';
import { TRAINING_GOALS, LEARNING_STAGES, normalizeTrainingSession, createTrainingSession, createTrainingSessionStore, describeTrainingSession } from './training-session.js?v=0.16.0';
import { getTrainingProgress } from './coaching-plan.js?v=0.16.0';
import { ComparisonPlayer } from './comparison-player.js?v=0.16.3';
import { CameraZoom } from './camera-zoom.js?v=0.7.0';
import { FrameMotionDetector } from './motion-detector.js?v=0.14.2';
import { makeVideoFile, canShareVideo, hasVideo, exportVideoBatch } from './video-export.js?v=0.14.0';
import { VIDEO_MODELS, CATALOG_DATE, DEFAULT_MODEL, getModel } from './model-catalog.js?v=0.13.1';
import { analyzeFrames, MAX_BODY_BYTES, MAX_FRAME_BYTES } from './analysis-client.js?v=0.17.0';
import { openVideoReader, seekVideoFrame } from './video-reader.js?v=0.5.4';
import { JumpTracker } from './tracker.js?v=6764207';
import { createSettingsStore, isValidApiKey } from './settings-store.js?v=0.16.3';
const $ = (id) => document.getElementById(id);
const ui = Object.fromEntries([...document.querySelectorAll('[id]')].map(el => [el.id, el]));
const comparison = new ComparisonPlayer({elements:ui,createElement:tag=>document.createElement(tag)});
const settingsStore=createSettingsStore({getStorage:()=>localStorage,appPath:new URL('./',import.meta.url).pathname});
const trainingSessionStore=createTrainingSessionStore({getStorage:()=>localStorage,appPath:new URL('./',import.meta.url).pathname});
let {session:trainingSession,persisted:trainingPersisted}=trainingSessionStore.snapshot();
let {apiKey,autoAnalyze,model,attention,comparePrevious,persisted:settingsPersisted}=settingsStore.snapshot();
let records = [], current = null, currentUrl = null, stream = null, detector = null, detectorPromise = null;
let analysisDetector=null,analysisDetectorPromise=null;
let preRollBuffer=null,captureStartedAt=0,motionCandidateAt=null;
let captureTrainingSession=null,captureTrainingJoinedAt=null;
let detectionActive=false,batchExportBusy=false;
let armed = false, processing = null, recorder = null, armedAt = 0, recordingStart = 0, departureAt = null;
let armTimer = null, inferenceTimer = null, wakeLock = null, finishing = false, discardCapture = false, pendingReason = '';
let keepScreenAwake=false,wakeLockPending=null,wakeLockGeneration=0;
let cameraOpenPromise=null,cameraGeneration=0;
let analysisController = null, analysisBusy = false, analysisRun = 0;
const MIN_RECORDING_MS=6000,MAX_RECORDING_MS=45000,END_TAIL_MS=3000;
let autoFinishAt=null,autoFinishReason='';
let tracker = new JumpTracker({maxDurationMs:MAX_RECORDING_MS, lostGraceMs:2200,minRecordingMs:MIN_RECORDING_MS});
const motionCanvas=document.createElement('canvas');motionCanvas.width=160;motionCanvas.height=90;
const motionContext=motionCanvas.getContext('2d',{alpha:false,willReadFrequently:true});
const motionDetector=new FrameMotionDetector({width:160,height:90,edgeRatio:.1,minChangedPixels:3});
let motionState=null,motionSince=null,lastMotionAt=null;
let zoomQuietUntil=0;
const cameraZoom=new CameraZoom({onChange:renderCameraZoom,onTransition:resetMotionForZoom});
function renderCameraZoom(state){
 ui.cameraZoom.hidden=!stream||!state.supported;ui.zoomUnavailable.hidden=!stream||state.supported;
 if(ui.cameraZoom.hidden)ui.cameraZoom.open=false;
 ui.zoomError.hidden=!state.error;ui.zoomError.textContent=state.error;
 if(!state.supported)return;
 const label=value=>Number(value.toFixed(2))+'×';
 ui.zoomSummaryValue.textContent=label(state.value);ui.zoomToggle.setAttribute('aria-label','相机变焦，当前'+label(state.value));
 ui.zoomValue.textContent=label(state.value);ui.zoomRange.min=state.min;ui.zoomRange.max=state.max;ui.zoomRange.step=state.step;ui.zoomRange.value=state.value;
 ui.zoomRange.setAttribute('aria-valuetext',label(state.value));ui.cameraZoom.setAttribute('aria-busy',String(state.busy));
 ui.zoomPresets.replaceChildren();
 const presets=[...new Set([state.min,...[1,2,3,5].filter(value=>value>=state.min&&value<=state.max)])];
 for(const value of presets){const button=document.createElement('button');button.type='button';button.textContent=label(value);button.setAttribute('aria-label','相机变焦 '+label(value));button.setAttribute('aria-pressed',String(Math.abs(value-state.value)<Math.max(.01,state.step/2)));button.onclick=()=>cameraZoom.set(value);ui.zoomPresets.append(button);}
}
function resetMotionForZoom(){
 zoomQuietUntil=performance.now()+1000;motionDetector.reset();motionState=null;motionSince=null;motionCandidateAt=null;drawTarget(null);
 if(!armed)return;
 if(departureAt===null){
  renderCameraState('warming');
  ui.cameraHint.textContent='变焦后请保持画面稳定';
 }else{
  tracker.startFromMotion([],recordingStart);lastMotionAt=performance.now();
  if(autoFinishReason!=='max_duration'){autoFinishAt=null;autoFinishReason='';}
 }
}
ui.zoomRange.oninput=()=>cameraZoom.set(Number(ui.zoomRange.value));
document.addEventListener('pointerdown',event=>{
 if(ui.cameraZoom.open&&!ui.cameraZoom.contains(event.target))ui.cameraZoom.open=false;
});
ui.cameraZoom.addEventListener('keydown',event=>{
 if(event.key==='Escape'&&ui.cameraZoom.open){event.preventDefault();ui.cameraZoom.open=false;ui.zoomToggle.focus();}
});
const formatTime = (t) => Number.isFinite(t) ? Math.floor(t/60).toString().padStart(2,'0') + ':' + Math.floor(t%60).toString().padStart(2,'0') : '00:00';
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
const reasons = {
 target_lost_after_receding:'目标远离并离开视野后，延时结束',
 visible_arc_finished:'根据目标运动变化，估计本次尝试结束',
 motion_finished:'画面恢复稳定后，延时结束本次录像',
 max_duration:'达到最长拍摄时间，已保留录像',
 manual:'手动结束拍摄', interrupted:'页面离开前台，录像已中断',
 waiting_timeout:'等待出发超时，未生成录像',
 track_ended:'摄像头中断，已保存可用录像'
};
function toast(message) { ui.toast.textContent=message; ui.toast.hidden=false; clearTimeout(toast.timer); toast.timer=setTimeout(()=>ui.toast.hidden=true,5000); }
function status(message,error=false) {ui.captureStatus.textContent=message; ui.statusDot.className='status-dot '+(error?'error':stream?'active':'');}
const cameraStateLabels={off:'相机未开启',ready:'取景就绪',warming:'正在校准',waiting:'等待出发',recording:'正在录制',saving:'正在保存'};
function renderCameraState(state,label=cameraStateLabels[state]){
 if(ui.cameraStage.dataset.state===state)return false;
 ui.cameraStage.dataset.state=state;
 ui.cameraBadge.classList.toggle('recording',state==='recording');
 ui.cameraBadge.replaceChildren(document.createElement('i'),label);
 return true;
}
function goalText(){return '自动识别动作';}
function trainingIsBusy(){return armed||!!processing||finishing||analysisBusy;}
function populateTrainingControls(){
 ui.trainingGoalSelect.replaceChildren();const free=document.createElement('option');free.value='';free.textContent='自由练习 · 自动识别';ui.trainingGoalSelect.append(free);
 for(const goal of TRAINING_GOALS){const option=document.createElement('option');option.value=goal.id;option.textContent=goal.label;ui.trainingGoalSelect.append(option);}
 ui.trainingStageSelect.replaceChildren();
 for(const stage of LEARNING_STAGES){const option=document.createElement('option');option.value=stage.id;option.textContent=stage.label;ui.trainingStageSelect.append(option);}
 syncTrainingControls();
}
function syncTrainingControls(){
 ui.trainingGoalSelect.value=trainingSession?.goal||'';ui.trainingStageSelect.value=trainingSession?.stage||'acquisition';ui.trainingDetailInput.value=trainingSession?.detail||'';
 renderTrainingControls();renderRecordTraining();
}
function renderTrainingControls(){
 const busy=trainingIsBusy(),free=!ui.trainingGoalSelect.value;
 ui.trainingSessionSummary.textContent=trainingSession?describeTrainingSession(trainingSession):'自由练习 · 自动识别';
 ui.trainingSessionSaveHint.textContent=trainingPersisted?'保存在本机':'暂留当前页面';
 ui.trainingGoalSelect.disabled=busy;ui.trainingStageSelect.disabled=busy||free;ui.trainingDetailInput.disabled=busy||free;ui.applyTrainingBtn.disabled=busy;ui.newTrainingGroupBtn.disabled=busy||free;
 ui.trainingStageHint.textContent=free?'无需设置目标，仍可拍摄、回放和分析。':LEARNING_STAGES.find(stage=>stage.id===ui.trainingStageSelect.value)?.description||'';
 if(ui.assignTrainingBtn)ui.assignTrainingBtn.disabled=busy;
}
function saveTrainingSelection(forceNew=false){
 if(trainingIsBusy()){toast('请先结束当前拍摄或分析，再调整训练组。');return;}
 const goal=ui.trainingGoalSelect.value,detail=ui.trainingDetailInput.value.trim(),stage=ui.trainingStageSelect.value;
 let next=null;
 try{
  if(goal)next=!forceNew&&trainingSession&&trainingSession.goal===goal&&trainingSession.detail===detail&&trainingSession.stage===stage?trainingSession:createTrainingSession({goal,detail,stage},{id:crypto.randomUUID(),now:Date.now()});
 }catch(error){toast(error.message||'请检查训练目标和阶段。');return;}
 ({session:trainingSession,persisted:trainingPersisted}=trainingSessionStore.save(next));
 syncTrainingControls();ui.trainingSetup.close();
 toast(trainingSession?'本组训练已设置，后续每跳持续沿用。':'已切换自由练习，历史训练记录仍保留。');
}
function renderRecordTraining(){
 if(!current){ui.recordTrainingSummary.textContent='自由练习';ui.assignTrainingBtn.hidden=true;ui.recordTrainingHint.textContent='';return;}
 const saved=normalizeTrainingSession(current.trainingSession);
 ui.recordTrainingSummary.textContent=saved?describeTrainingSession(saved):'自由练习 · 未指定训练目标';
 ui.assignTrainingBtn.hidden=!trainingSession||saved?.id===trainingSession.id||!hasVideo(current);ui.assignTrainingBtn.disabled=trainingIsBusy();
 ui.recordTrainingHint.textContent=saved?'本跳保留以上目标，后续设置不会自动改写它；目标不代表实际动作已经完成。':trainingSession?'可将这段视频加入当前训练组后再分析。':'在拍摄页设置目标后，可将这段视频加入训练组。';
}
async function assignCurrentTraining(){
 if(!current||!hasVideo(current)||!trainingSession||trainingIsBusy())return;
 const record=current,session=normalizeTrainingSession(trainingSession);
 if(!session||normalizeTrainingSession(record.trainingSession)?.id===session.id)return;
 if(record.analysis&&!confirm('将本跳加入当前训练组会清除本跳原有分析和练习感受，视频仍保留。是否继续？'))return;
 record.trainingSession=session;record.trainingJoinedAt=Date.now();record.analysis=null;record.keyframes=[];
 delete record.trainingContext;delete record.practiceFeeling;
 record.actionMode='auto';record.actionType='待识别动作';record.action='自动识别动作';
 await persistRecord(record);
 if(current===record){updateRecognizedAction(record);renderRecordTraining();renderAnalysis();}
 renderHistory();toast('已加入当前训练组，可以重新分析这一跳。');
}
populateTrainingControls();
ui.trainingForm.onsubmit=event=>{event.preventDefault();saveTrainingSelection();};
ui.trainingGoalSelect.onchange=ui.trainingStageSelect.onchange=renderTrainingControls;
ui.newTrainingGroupBtn.onclick=()=>saveTrainingSelection(true);
ui.assignTrainingBtn.onclick=assignCurrentTraining;
function updateRecognizedAction(record){
 const recognized=record.analysis?.analysis?.recognizedAction;
 ui.clipTitle.textContent=recognized?.type||record.actionType||'待识别动作';
 if(ui.recognizedAction)ui.recognizedAction.hidden=!recognized;
 ui.recognizedActionHint.textContent=recognized?recognized.description:'分析时自动识别动作，无需选择或输入。';
 ui.actionEvidenceList.replaceChildren();ui.actionEvidencePanel.hidden=!recognized?.features;
 if(recognized?.features){
  const labels={yes:'观察到',no:'未见相应表现',uncertain:'暂无法确认'};
  const show=(label,feature)=>{
   if(!feature)return;
   const row=appendText(ui.actionEvidenceList,'div','','recognition-evidence');
   appendText(row,'strong',label+'：'+(labels[feature.state]||'暂无法确认'));
   if(!feature.evidence?.length)appendText(row,'p','本项暂不作确定判断。');
   for(const evidence of feature.evidence||[]){
    appendText(row,'p',evidence.observation);
    const button=appendText(row,'button','回看 '+evidence.time.toFixed(2)+'s','time-link');button.type='button';button.onclick=()=>reviewAt(evidence.time);
   }
  };
  show('转体',recognized.features.rotation);show('抓板',recognized.features.grab);
  if(recognized.otherAction)show('其他动作',{state:'yes',evidence:recognized.otherAction.evidence});
 }
}
function setView(view) {
 const reviewing=view==='review';
 if(reviewing&&ui.attentionDialog.open)ui.attentionDialog.close();
 if(reviewing&&ui.trainingSetup.open)ui.trainingSetup.close();
 if(!reviewing){
  if(comparison.active)comparison.pause();
  else ui.reviewVideo.pause();
 }
 ui.captureView.hidden=reviewing;ui.reviewView.hidden=!reviewing;
 ui.captureTab.classList.toggle('active',!reviewing);ui.reviewTab.classList.toggle('active',reviewing);
 ui.captureTab.setAttribute('aria-current',reviewing?'false':'page');
 ui.reviewTab.setAttribute('aria-current',reviewing?'page':'false');
 if(reviewing){renderHistory();if(!comparison.active)renderComparison();}
}
function updateModelHint() {
 ui.modelValidation.hidden=true;
 const selected=getModel(ui.modelSelect.value);
 ui.modelHint.textContent=(selected?.thinking?'此模型始终开启思考，可能需要更长时间。':'按模型支持的方式调用；优先使用非思考模式。')+' 当前发送视频画面，不发送音频。';
}
function populateModels() {
 const groups=new Map();ui.modelSelect.replaceChildren();
 for(const entry of VIDEO_MODELS){let group=groups.get(entry.group);if(!group){group=document.createElement('optgroup');group.label=entry.group;groups.set(entry.group,group);ui.modelSelect.append(group);}const option=document.createElement('option');option.value=entry.id;option.textContent=entry.id+(entry.id===DEFAULT_MODEL?' · 推荐':entry.thinking?' · 思考模式':'');group.append(option);}
 ui.modelCatalogInfo.textContent='已按提供的免费额度清单筛选 '+VIDEO_MODELS.length+' 个视频型号及版本 · '+CATALOG_DATE;
 ui.modelSelect.value=model;updateModelHint();
}
function showSettings() {ui.apiKeyInput.value=apiKey;ui.autoAnalyzeInput.checked=autoAnalyze;ui.modelSelect.value=model;ui.comparePreviousInput.checked=comparePrevious;updateModelHint();ui.settingsDialog.showModal();}
function readJumpIntent(){
 return normalizeJumpIntent({action:ui.jumpActionInput.value,mastery:ui.jumpMasteryInput.value});
}
function renderAttentionIndicator(){
 const hasContext=!!attention.trim()||!!readJumpIntent();
 ui.attentionIndicator.hidden=!hasContext;
 ui.attentionBtn.setAttribute('aria-label',hasContext?'特别关注，已设置':'特别关注');
}
function renderSettingsStatus(){
 renderAttentionIndicator();
 ui.analysisPrivacy.textContent=apiKey?'百炼 · '+model+' · '+(settingsPersisted?'密钥已保存在本机':'密钥暂留本次页面')+(autoAnalyze?' · 已允许每跳自动分析':''):'分析使用抽取的画面和填写的复盘参考。请先设置百炼 API Key。';
 ui.settingsSaveHint.textContent=settingsPersisted?'模型、对比开关和特别关注会自动保存在此浏览器，下次打开自动恢复。':'本机存储不可用：当前设置仍可使用，但刷新后可能无法恢复。';
}
function saveSettings(patch){
 const result=settingsStore.update(patch);
 if(result.apiKey!==apiKey||result.model!==model)analysisController?.abort();
 ({apiKey,autoAnalyze,model,attention,comparePrevious,persisted:settingsPersisted}=result);
 ui.comparePreviousInput.checked=comparePrevious;if(ui.jumpAttentionInput.value!==attention)ui.jumpAttentionInput.value=attention;
 renderSettingsStatus();return result;
}
populateModels();
ui.jumpAttentionInput.value=attention;ui.comparePreviousInput.checked=comparePrevious;
renderSettingsStatus();
ui.comparePreviousInput.onchange=()=>{saveSettings({comparePrevious:ui.comparePreviousInput.checked});if(!analysisBusy)renderComparison();};
ui.apiKeyInput.oninput=()=>{
 saveSettings({apiKey:ui.apiKeyInput.value});
 ui.autoAnalyzeInput.checked=autoAnalyze;
};
ui.modelSelect.onchange=()=>{updateModelHint();if(getModel(ui.modelSelect.value))saveSettings({model:ui.modelSelect.value});};
ui.autoAnalyzeInput.onchange=()=>{
 const value=ui.apiKeyInput.value.trim();
 if(ui.autoAnalyzeInput.checked&&!isValidApiKey(value)){ui.autoAnalyzeInput.checked=false;toast('开启自动分析前，请先填写完整的 API Key。');return;}
 saveSettings({apiKey:value,autoAnalyze:ui.autoAnalyzeInput.checked});
};
const dbPromise = new Promise((resolve,reject)=>{
 if(!('indexedDB' in window)){reject(new Error('本机不支持本地记录'));return;}
 const req=indexedDB.open('airbag-journal-v1',1);
 req.onupgradeneeded=()=>req.result.createObjectStore('clips',{keyPath:'id'});
 req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
});
async function dbOp(mode,fn) {
 const db=await dbPromise;
 return new Promise((resolve,reject)=>{
  const tx=db.transaction('clips',mode), store=tx.objectStore('clips');let result;
  try {const req=fn(store);req.onsuccess=()=>result=req.result;}catch(err){tx.abort();reject(err);return;}
  tx.oncomplete=()=>resolve(result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
 });
}
async function persistRecord(record) {
 try {await dbOp('readwrite',s=>s.put(record));record.persisted=true;return true;}
 catch {record.persisted=false;toast('本地空间不足或存储不可用：本跳暂留内存，请下载重要视频。');return false;}
}
async function initializeHistory() {
 try {
  const stored=await dbOp('readonly',s=>s.getAll());
  const existing=new Set(records.map(record=>record.id));
  for(const record of stored){
   if(!existing.has(record.id)){record.persisted=true;records.push(record);}
  }
  records.sort((a,b)=>b.createdAt-a.createdAt);
  if(records.length&&!current&&!processing&&!armed&&!finishing) await selectRecord(records[0]);}
 catch {toast('当前浏览器无法保存历史记录；仍可拍摄、分析和下载。');}
 ui.reviewCount.textContent=String(records.length);renderHistory();
}
function renderCaptureActions() {
 const changing=!!processing||finishing;
 ui.armBtn.disabled=changing||(!armed&&analysisBusy);
 ui.armLabel.textContent=finishing?'正在保存…':processing==='camera'?'准备相机…':processing==='import'?'读取视频…':armed?'结束探测':'开始探测';
 ui.armBtn.setAttribute('aria-pressed',String(armed));
 ui.armBtn.classList.toggle('detecting',armed);
 ui.nextJumpBtn.disabled=armed||changing||analysisBusy;
 const intentLocked=analysisBusy||processing==='import'||finishing;
 ui.attentionBtn.disabled=intentLocked;
 ui.jumpActionInput.disabled=intentLocked;
 ui.jumpMasteryInput.disabled=intentLocked;
 ui.openCameraBtn.hidden=!!stream;
 ui.openCameraBtn.disabled=changing||!!cameraOpenPromise;
 ui.closeCameraBtn.hidden=!stream||armed||changing;
 ui.trainingBtn.disabled=trainingIsBusy();
 renderTrainingControls();
}
function setCaptureControls(busy) {
 ui.armBtn.hidden=false;renderCaptureActions();ui.recordActions.hidden=!busy||!recorder||departureAt===null;ui.importBtn.disabled=busy||!!processing||finishing;
 ui.reviewTab.disabled=busy||!!processing||finishing;
}
function keepAwake() {
 keepScreenAwake=true;
 if(document.hidden||wakeLock||wakeLockPending||!navigator.wakeLock)return Promise.resolve();
 const generation=wakeLockGeneration;
 const pending=Promise.resolve().then(async()=>{
  try{
   const lock=await navigator.wakeLock.request('screen');
   if(document.hidden||generation!==wakeLockGeneration){await lock.release().catch(()=>{});return;}
   wakeLock=lock;
   lock.addEventListener('release',()=>{
    if(wakeLock!==lock)return;wakeLock=null;
    if(keepScreenAwake&&!document.hidden)setTimeout(()=>{if(keepScreenAwake&&!document.hidden)keepAwake();},1000);
   });
  }catch{}
  finally{if(wakeLockPending===pending)wakeLockPending=null;}
 });
 wakeLockPending=pending;return pending;
}
function releaseAwake(){wakeLockGeneration++;wakeLockPending=null;const lock=wakeLock;wakeLock=null;if(lock)lock.release().catch(()=>{});}
function stopStream(value){value?.getTracks().forEach(track=>{track.onended=null;if(track.readyState!=='ended')track.stop();});}
function openCamera() {
 if(cameraOpenPromise)return cameraOpenPromise;
 if(stream)return Promise.resolve(stream);
 const generation=++cameraGeneration;
 let acquired=null;
 // Defer the body until the shared promise has been assigned, including when
 // feature checks fail synchronously before getUserMedia is reached.
 const operation=Promise.resolve().then(async()=>{
  try {
   if(!window.isSecureContext)throw new Error('拍摄需要 HTTPS 链接，请通过已发布的网站打开。');
   if(!navigator.mediaDevices?.getUserMedia)throw new Error('当前浏览器不支持网页拍摄，请用 Safari 打开，或导入已有视频。');
   if(document.hidden||generation!==cameraGeneration)throw new DOMException('相机准备已取消，请返回页面后重试。','AbortError');
   status('正在请求摄像头权限…');
   acquired=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:'environment'},width:{ideal:1280},height:{ideal:720},frameRate:{ideal:60,max:60}}});
   if(document.hidden||generation!==cameraGeneration)throw new DOMException('相机准备已取消，请返回页面后重试。','AbortError');
   stream=acquired;
   ui.cameraVideo.srcObject=acquired;ui.cameraVideo.hidden=false;ui.cameraPlaceholder.hidden=true;ui.cameraStage.classList.add('live');
   await ui.cameraVideo.play();
   if(document.hidden||generation!==cameraGeneration||stream!==acquired)throw new DOMException('相机准备已取消，请返回页面后重试。','AbortError');
   const settings=acquired.getVideoTracks()[0].getSettings();
   cameraZoom.attach(acquired.getVideoTracks()[0]);
   ui.cameraQuality.textContent=(settings.width||'')+' × '+(settings.height||'')+' · '+Math.round(settings.frameRate||30)+' fps';
   renderCameraState('ready');
   ui.cameraHint.textContent='将出发区对准画面中央';status('相机已开启');renderCaptureActions();
   acquired.getVideoTracks()[0].onended=()=>{if(stream!==acquired)return;if(armed)finishCapture('track_ended');else closeCamera();};
   return acquired;
  }catch(err){
   if(generation===cameraGeneration)closeCamera();
   if(acquired!==stream)stopStream(acquired);
   if(err.name==='NotAllowedError')throw new Error('摄像头权限未开启。请在 Safari 网站设置中允许相机，再重试。');
   if(err.name==='NotReadableError')throw new Error('摄像头暂时不可用，请关闭其他正在使用相机的应用。');
   throw err;
  }finally{if(cameraOpenPromise===operation)cameraOpenPromise=null;}
 });
 cameraOpenPromise=operation;renderCaptureActions();return operation;
}
function closeCamera() {
 if(armed)return;
 cameraGeneration++;cameraOpenPromise=null;
 detectionActive=false;clearTimeout(inferenceTimer);
 if(stream){stopStream(stream);stream=null;}
 cameraZoom.attach(null);
 ui.cameraVideo.srcObject=null;ui.cameraVideo.hidden=true;ui.cameraPlaceholder.hidden=false;ui.cameraStage.classList.remove('live');
 renderCameraState('off');ui.cameraQuality.textContent='';
 const ctx=ui.trackingCanvas.getContext('2d');ctx.clearRect(0,0,ui.trackingCanvas.width,ui.trackingCanvas.height);
 renderCaptureActions();status('相机已关闭');ui.cameraHint.textContent='点击「开始探测」准备出发';ui.recordClock.textContent='00:00';
}
async function createPersonDetector(delegate) {
 const {FilesetResolver,ObjectDetector}=await import(new URL('./vision/vision_bundle.mjs',import.meta.url).href);
 const fileset=await FilesetResolver.forVisionTasks(new URL('./vision/wasm',import.meta.url).href);
 return ObjectDetector.createFromOptions(fileset,{baseOptions:{modelAssetPath:new URL('./vision/model.tflite',import.meta.url).href,delegate},runningMode:'VIDEO',scoreThreshold:.38,maxResults:8,categoryAllowlist:['person']});
}
async function loadAnalysisDetector(){
 if(analysisDetector)return analysisDetector;
 if(!analysisDetectorPromise)analysisDetectorPromise=createPersonDetector('CPU').then(value=>{analysisDetector=value;return value;}).catch(error=>{analysisDetectorPromise=null;throw error;});
 return analysisDetectorPromise;
}
async function loadDetector() {
 if(detector)return detector;
 if(detectorPromise)return detectorPromise;
 detectorPromise=(async()=>{
  status('首次准备：正在加载本地人物检测资源…');
  try{detector=await createPersonDetector('GPU');}catch{detector=await createPersonDetector('CPU');}
  return detector;
 })();
 try{return await detectorPromise;}catch(err){detectorPromise=null;throw new Error('人物检测资源未能加载。请检查网络后重试；也可以先导入视频复盘。');}
}
function drawTarget(rect) {
 const canvas=ui.trackingCanvas,video=ui.cameraVideo;
 const width=Math.round(canvas.clientWidth*devicePixelRatio),height=Math.round(canvas.clientHeight*devicePixelRatio);
 if(canvas.width!==width)canvas.width=width;
 if(canvas.height!==height)canvas.height=height;
 const ctx=canvas.getContext('2d');ctx.clearRect(0,0,canvas.width,canvas.height);
 if(!rect||!video.videoWidth)return;
 const scale=Math.min(canvas.width/video.videoWidth,canvas.height/video.videoHeight);
 const x=(canvas.width-video.videoWidth*scale)/2+rect.x*video.videoWidth*scale;
 const y=(canvas.height-video.videoHeight*scale)/2+rect.y*video.videoHeight*scale;
 const w=rect.w*video.videoWidth*scale,h=rect.h*video.videoHeight*scale;
 ctx.strokeStyle='#d9edaa';ctx.lineWidth=2*devicePixelRatio;ctx.setLineDash([10*devicePixelRatio,5*devicePixelRatio]);ctx.strokeRect(x,y,w,h);
 ctx.fillStyle='#d9edaa';ctx.font=(10*devicePixelRatio)+'px sans-serif';ctx.fillText('本次目标',Math.max(5,x),Math.max(14*devicePixelRatio,y-8*devicePixelRatio));
}
function detectFrameChange(video) {
 motionContext.drawImage(video,0,0,motionCanvas.width,motionCanvas.height);
 const pixels=motionContext.getImageData(0,0,motionCanvas.width,motionCanvas.height).data;
 const gray=new Uint8Array(pixels.length/4);
 for(let i=0,j=0;i<pixels.length;i+=4,j++)gray[j]=(pixels[i]*77+pixels[i+1]*150+pixels[i+2]*29)>>8;
 const now=performance.now();
 motionState=motionDetector.update(gray,now,{learning:armed&&departureAt===null&&now-armedAt<2000});return motionState.moving&&motionState.changedRatio>=.05;
}
function startPreRecording() {
 const mime=['video/mp4;codecs=avc1.42E01E','video/mp4;codecs=avc1','video/mp4'].find(type=>MediaRecorder.isTypeSupported(type));
 if(!mime)throw new Error('当前浏览器无法录制预录视频，请使用 iPhone Safari。');
 const capture=new MediaRecorder(stream,{mimeType:mime,videoBitsPerSecond:4500000,videoKeyFrameIntervalDuration:1000});
 const buffer=new Mp4PreRoll({keepSeconds:2});
 let finalized=false;
 recorder=capture;preRollBuffer=buffer;captureStartedAt=performance.now();
 capture.ondataavailable=event=>{
  if(recorder!==capture||!event.data.size)return;
  buffer.append(event.data).catch(error=>{
   if(recorder!==capture||finishing)return;
   finishCapture('track_ended',true);toast('预录处理失败：'+error.message);
  });
 };
 capture.onerror=()=>{if(recorder===capture)finishCapture('track_ended');};
 capture.onstop=()=>{
  if(finalized||recorder!==capture)return;
  finalized=true;return finalizeRecording();
 };
 try{capture.start(250);}catch(error){recorder=null;preRollBuffer=null;buffer.dispose();throw error;}
}
function startMotionRecording(detections) {
 if(!recorder||recorder.state!=='recording'||departureAt!==null)return;
 preRollBuffer.commit();
 captureTrainingJoinedAt=Date.now();
 recordingStart=performance.now();departureAt=recordingStart;
 lastMotionAt=recordingStart;
 autoFinishAt=null;autoFinishReason='';tracker.startFromMotion(detections,departureAt);
 setCaptureControls(true);
 renderCameraState('recording');
 ui.cameraHint.textContent='已保留出发前画面';status('已检测到出发，正在录制这一跳');
}
async function armCapture() {
 if(armed||processing||finishing||analysisBusy)return;
 captureTrainingSession=normalizeTrainingSession(trainingSession);captureTrainingJoinedAt=Date.now();
 processing='camera';setCaptureControls(false);
 try{
  await openCamera();
  if(document.hidden)throw new Error('请保持页面在前台，再点击准备。');
  if(!window.MediaRecorder)throw new Error('当前浏览器不支持录像，请使用较新的 Safari 或导入已有视频。');
  recorder=null;motionCandidateAt=null;departureAt=null;recordingStart=0;armedAt=performance.now();discardCapture=false;finishing=false;pendingReason='';
  armed=true;detectionActive=true;autoFinishAt=null;clearTimeout(inferenceTimer);tracker.reset();motionDetector.reset();motionState=null;motionSince=null;lastMotionAt=null;startPreRecording();setCaptureControls(true);keepAwake();
  // Person detection helps follow the attempt, but must not block motion start.
  loadDetector().catch(()=>{if(armed)status('画面变化检测已就绪 · 人物跟踪暂不可用');});
  ui.recordClock.textContent='00:00';
  renderCameraState('warming');ui.cameraHint.textContent='请保持画面稳定';status('正在校准，等取景器显示「等待出发」再出发');
  armTimer=setInterval(()=>{
   const now=performance.now();if(departureAt!==null)ui.recordClock.textContent=formatTime((now-recordingStart)/1000);
   if(departureAt!==null&&now-recordingStart>=MAX_RECORDING_MS)queueAutoFinish('max_duration',now);
   if(autoFinishAt!==null&&now>=autoFinishAt)finishCapture(autoFinishReason);
  },200);
  detectLoop();
 }catch(err){if(!recorder){armed=false;detectionActive=false;closeCamera();}status(err.message,true);toast(err.message);}
 finally{processing=null;setCaptureControls(armed);}
}
function queueAutoFinish(reason,now){
 if(autoFinishAt!==null)return;autoFinishReason=reason;autoFinishAt=Math.max(recordingStart+MIN_RECORDING_MS,now+END_TAIL_MS);
 ui.cameraHint.textContent='正在保留结束后的气垫画面';
}
function detectLoop() {
 if(!armed||!stream)return;
 const started=performance.now();
 try{
  const video=ui.cameraVideo;
  const zoomSettling=cameraZoom.state.busy||performance.now()<zoomQuietUntil;
  if(video.readyState>=2&&video.videoWidth&&!zoomSettling){
   const now=performance.now(),changed=detectFrameChange(video);
   // Completion uses its own threshold regardless of how recording started.
   const completionMotion=motionState?.completionMoving??(motionState?.changedRatio>=.002);
   if(armed&&departureAt!==null&&completionMotion){
    lastMotionAt=now;
    if(autoFinishReason==='motion_finished'){autoFinishAt=null;autoFinishReason='';ui.cameraHint.textContent='正在录像 · 自动结束最短 6 秒';}
   }
   let detections=[];
   if(detector&&!analysisBusy&&!finishing){try{
    const result=detector.detectForVideo(video,now);
    detections=(result.detections||[]).map(d=>({x:d.boundingBox.originX/video.videoWidth,y:d.boundingBox.originY/video.videoHeight,w:d.boundingBox.width/video.videoWidth,h:d.boundingBox.height/video.videoHeight,score:d.categories[0]?.score||0}));
   }catch{/* Motion detection continues if person inference fails. */}}
   if(armed&&departureAt===null){
    const warmingUp=now-armedAt<2000;
    if(!warmingUp&&renderCameraState('waiting')){
     ui.cameraHint.textContent='准备好即可出发';
     status('本机正在预录，检测到出发后将保存录像');
    }
    if(!warmingUp&&motionState?.completionMoving)motionCandidateAt??=now;
    else if(!motionState?.completionMoving)motionCandidateAt=null;
    if(!warmingUp&&changed)motionSince??=now;
    else motionSince=null;
    if(!warmingUp&&(motionState?.localDeparture||(motionSince!==null&&now-motionSince>=350))){
     try{startMotionRecording(detections);}catch(error){finishCapture('track_ended',true);toast('未能开始录像：'+error.message);return;}
    }
   }
   const info=armed&&departureAt!==null?tracker.update(detections,now):{state:'waiting',target:detections.sort((a,b)=>b.w*b.h*b.score-a.w*a.h*a.score)[0]||null};
   drawTarget(info.target);
   if(armed&&info.state==='complete'&&now-recordingStart>=MIN_RECORDING_MS)queueAutoFinish(info.reason,now);
   if(armed&&departureAt!==null&&lastMotionAt!==null&&now-lastMotionAt>=1000)queueAutoFinish('motion_finished',now);
  }
 }catch{status('跟踪暂时中断，录像继续；可手动结束',true);}
 inferenceTimer=setTimeout(detectLoop,Math.max(40,180-(performance.now()-started)));
}
function finishCapture(reason='manual',discard=false) {
 if(!armed||finishing)return;
 const waiting=departureAt===null;
 if(reason==='interrupted'||reason==='track_ended'||(reason==='manual'&&waiting))detectionActive=false;
 finishing=true;armed=false;pendingReason=reason;discardCapture=discard;autoFinishAt=null;
 clearInterval(armTimer);clearTimeout(inferenceTimer);setCaptureControls(false);
 renderCameraState('saving',discard||waiting?'正在结束':'正在保存');
 status(discard?'正在取消本次…':waiting?'正在结束探测…':'正在保存这一跳…');
 if(recorder){if(recorder.state!=='inactive')recorder.stop();}else finalizeRecording();
}
async function getVideoMetadata(blob) {
 const reader=await openVideoReader(blob,{readyState:1});
 try{
  const video=reader.video;let duration=video.duration;
  if(!Number.isFinite(duration)){try{video.currentTime=1e10;await sleep(250);duration=video.duration;}catch{} }
  if(!Number.isFinite(duration)&&video.seekable.length)duration=video.seekable.end(video.seekable.length-1);
  return {duration,width:video.videoWidth,height:video.videoHeight};
 }finally{reader.dispose();}
}
async function seekVideo(video,time,signal){return seekVideoFrame(video,time,{signal});}
async function getPoster(blob,time=0) {
 let reader;
 try{reader=await openVideoReader(blob);const v=reader.video;await seekVideo(v,Math.max(.01,time));
 const c=document.createElement('canvas'),scale=Math.min(1,240/Math.max(v.videoWidth,v.videoHeight));c.width=Math.max(1,Math.round(v.videoWidth*scale));c.height=Math.max(1,Math.round(v.videoHeight*scale));c.getContext('2d').drawImage(v,0,0,c.width,c.height);return c.toDataURL('image/jpeg',.65);
 }catch{return '';}finally{reader?.dispose();}
}
async function reviewNewClip(clip){
 records.unshift(clip);
 ui.jumpActionInput.value='';ui.jumpMasteryInput.value='';
 renderAttentionIndicator();
 await persistRecord(clip);
 await selectRecord(clip,{internal:true});
 setView('review');window.scrollTo({top:0,behavior:'instant'});
}
async function finalizeRecording() {
 const didRecord=departureAt!==null;
 const buffer=preRollBuffer;
 const jumpIntent=readJumpIntent();
 let blob=null,retained=null;
 const elapsed=didRecord?(performance.now()-recordingStart)/1000:0;
 const detectedAction=goalText();const shouldAnalyze=autoAnalyze&&!!apiKey&&!!departureAt&&pendingReason!=='interrupted';
 if(!detectionActive)closeCamera();
 if(!document.hidden)keepAwake();
 try{
  if(!didRecord){status(pendingReason==='waiting_timeout'?reasons.waiting_timeout:'已停止侦测，未生成录像');return;}
  if(discardCapture){status('已取消，准备好后可以重新拍摄');return;}
  retained=await buffer.finish();blob=retained.blob;
  if(blob.size<100)throw new Error('本跳视频数据不足，请重试。');
  const fallbackDuration=retained.duration||elapsed;
  let meta;try{meta=await getVideoMetadata(blob);}catch{meta={duration:fallbackDuration,width:0,height:0};}
  if(!Number.isFinite(meta.duration)||meta.duration<=0)meta.duration=fallbackDuration;
  const clip={id:crypto.randomUUID(),createdAt:Date.now(),source:'camera',name:'现场拍摄',blob,duration:meta.duration,width:meta.width,height:meta.height,action:detectedAction,actionMode:'auto',actionType:'待识别动作',actionDetail:'',focus:'',trainingSession:captureTrainingSession,trainingJoinedAt:captureTrainingJoinedAt,attention,...(jumpIntent?{jumpIntent}:{}),contentStart:0,contentStartConfirmed:true,preRoll:{seconds:retained.preRollSeconds,triggerOffset:Math.max(0,(departureAt-captureStartedAt)/1000-retained.startTime),motionOffset:Math.max(0,((motionCandidateAt??departureAt)-captureStartedAt)/1000-retained.startTime)},trimStart:0,trimEnd:meta.duration,reason:pendingReason,note:reasons[pendingReason]||'自动检测结束',poster:'',analysis:null};
  clip.poster=await getPoster(blob,clip.trimStart+.1);
  await reviewNewClip(clip);
  if(shouldAnalyze)setTimeout(()=>{if(current===clip&&autoAnalyze&&apiKey&&!document.hidden)analyzeCurrent();},0);else if(autoAnalyze&&!apiKey)toast('录像已保存。请在设置中填写百炼模型 Key 后分析。');
 }catch(err){toast('录像处理失败：'+err.message);}
 finally{
  buffer?.dispose();if(preRollBuffer===buffer)preRollBuffer=null;
  captureTrainingSession=null;captureTrainingJoinedAt=null;
  finishing=false;recorder=null;setCaptureControls(false);
  if(detectionActive){
   drawTarget(null);
   renderCameraState('ready');
   ui.cameraHint.textContent='将出发区对准画面中央';ui.recordClock.textContent='00:00';
   status(discardCapture?'已取消本次录制':'本跳已结束，点击「开始探测」准备下一跳');
  }
 }
}
async function importVideo(file) {
 if(!file)return;
 if(armed||processing||finishing||analysisBusy){toast('请先结束当前拍摄或分析。');return;}
 if(file.size>500*1024*1024){toast('请先选择较短的一跳视频，文件需小于 500 MB。');return;}
 const importedSession=normalizeTrainingSession(trainingSession),trainingJoinedAt=Date.now();
 const jumpIntent=readJumpIntent();
 processing='import';renderCaptureActions();ui.importBtn.disabled=true;toast('正在读取视频…');
 try {
  const meta=await getVideoMetadata(file);
  if(!Number.isFinite(meta.duration)||meta.duration<=0)throw new Error('未能读取视频时长，请换成 MP4 后重试。');
  const clip={id:crypto.randomUUID(),createdAt:Date.now(),source:'import',name:file.name,blob:file,duration:meta.duration,width:meta.width,height:meta.height,action:goalText(),actionMode:'auto',actionType:'待识别动作',actionDetail:'',focus:'',trainingSession:importedSession,trainingJoinedAt,attention,...(jumpIntent?{jumpIntent}:{}),trimStart:0,trimEnd:Math.min(meta.duration,60),reason:'import',note:'导入的原始视频',poster:'',analysis:null};
  clip.poster=await getPoster(file,.1);
  await reviewNewClip(clip);
  if(clip.persisted)toast(meta.duration>60?'视频已导入。请先选择其中一跳，最长 60 秒。':'视频已导入，分析时会自动识别动作。');
 }catch(err){toast(err.message);}finally{processing=null;renderCaptureActions();ui.importBtn.disabled=false;ui.fileInput.value='';renderRecordTraining();}
}
function renderClipMeta(record){
 ui.clipMeta.textContent=(hasVideo(record)?'':'视频已清理 · ')+record.duration.toFixed(1)+' 秒 · '+(record.width?record.width+' × '+record.height+' · ':'')+record.note+(record.persisted?' · 已保存在本机':' · 暂留当前页面');
}
function trimText(time){
 // Display milliseconds without rounding the playable endpoint past duration.
 const value=Math.floor(time*1000+1e-8)/1000;
 return Number.isInteger(value)?value.toFixed(1):String(value);
}
function renderTrim(record){
 ui.trimStart.max=ui.trimEnd.max=record.duration;
 ui.trimStart.value=trimText(record.trimStart);ui.trimEnd.value=trimText(record.trimEnd);
 ui.trimLabel.textContent=ui.trimStart.value+'–'+ui.trimEnd.value+' 秒';
}
function readTrim(record){
 const read=(field,original)=>{
  if(!field.value.trim())return NaN;
  const value=Number(field.value);
  // Keep original sub-millisecond precision when a displayed bound was untouched.
  return value===Number(trimText(original))?original:value;
 };
 const start=read(ui.trimStart,record.trimStart),end=read(ui.trimEnd,record.trimEnd);
 return {start,end,changed:start!==record.trimStart||end!==record.trimEnd};
}
async function selectRecord(record,{internal=false}={}) {
 if(armed||(!internal&&(processing||finishing))){toast('请先完成当前拍摄或保存。');return;}
 if(analysisBusy){toast('请先等待或取消当前分析，再切换视频。');return;}
 comparison.close();current=record;if(currentUrl)URL.revokeObjectURL(currentUrl);currentUrl=hasVideo(record)?URL.createObjectURL(record.blob):null;
 if(currentUrl&&record.poster)ui.reviewVideo.poster=record.poster;
 else ui.reviewVideo.removeAttribute('poster');
 if(currentUrl)ui.reviewVideo.src=currentUrl;else{ui.reviewVideo.removeAttribute('src');ui.reviewVideo.load();}setReviewSpeed(1);ui.reviewVideo.loop=false;
 ui.reviewVideo.onloadedmetadata=()=>{ui.reviewVideo.currentTime=record.trimStart;};
 ui.reviewEmpty.hidden=true;ui.reviewContent.hidden=false;
 updateRecognizedAction(record);ui.clipSource.textContent=(record.source==='camera'?'现场拍摄':'本地导入')+' / '+new Date(record.createdAt).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
 const jumpIntent=normalizeJumpIntent(record.jumpIntent);
 ui.clipIntent.hidden=!jumpIntent;
 ui.clipPlannedActionField.hidden=!jumpIntent?.action;ui.clipPlannedAction.textContent=jumpIntent?.action||'';
 ui.clipMasteryField.hidden=!jumpIntent?.mastery;ui.clipMastery.textContent=jumpIntent?.mastery||'';
 renderClipMeta(record);
 renderTrim(record);
 ui.deleteClipBtn.disabled=false;ui.analyzeBtn.disabled=!hasVideo(record);ui.applyTrimBtn.disabled=!hasVideo(record);ui.trimStart.disabled=!hasVideo(record);ui.trimEnd.disabled=!hasVideo(record);ui.reviewVideo.hidden=!hasVideo(record);ui.prevFrameBtn.disabled=!hasVideo(record);ui.nextFrameBtn.disabled=!hasVideo(record);ui.loopBtn.disabled=!hasVideo(record);ui.analysisProgress.hidden=true;ui.analysisError.hidden=true;ui.analysisIdle.hidden=!!record.analysis;
 updateVideoSaveControls();renderRecordTraining();renderAnalysis();ui.loopBtn.disabled=!hasVideo(record)||comparison.active;renderHistory();ui.reviewCount.textContent=String(records.length);
}
function updateHistoryControls(){
 const busy=batchExportBusy||processing==='delete'||processing==='trim'||analysisBusy;
 ui.batchExportBtn.disabled=busy||!records.some(hasVideo);
 ui.clearRecordsBtn.disabled=busy||!records.length;
}
function renderHistory() {
 ui.historyList.replaceChildren();ui.historyTotal.textContent=String(records.length);updateHistoryControls();
 for(const record of records){
  const btn=document.createElement('button');btn.className='history-item'+(record===current?' active':'');
  const img=document.createElement('img');if(record.poster)img.src=record.poster;img.alt='';
  const div=document.createElement('div'),title=document.createElement('strong'),small=document.createElement('small');
  title.textContent=record.actionType||'这一跳';small.textContent=new Date(record.createdAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})+' · '+record.duration.toFixed(1)+'秒 · '+(record.analysis?'已分析':'待复盘')+(hasVideo(record)?'':' · 视频已清理');
  div.append(title,small);btn.append(img,div);btn.onclick=()=>selectRecord(record);ui.historyList.append(btn);
 }
}
let loopEnabled=true;
ui.reviewVideo.addEventListener('play',()=>{
 if(!hasVideo(current)||comparison.active)return;
 const video=ui.reviewVideo;
 if(video.currentTime<current.trimStart||video.currentTime>=current.trimEnd)video.currentTime=current.trimStart;
});
ui.reviewVideo.addEventListener('timeupdate',()=>{
 if(!hasVideo(current)||comparison.active)return;
 if(!ui.reviewVideo.paused&&ui.reviewVideo.currentTime<current.trimStart)ui.reviewVideo.currentTime=current.trimStart;
 if(!ui.reviewVideo.paused&&ui.reviewVideo.currentTime>=current.trimEnd-.05){
  if(loopEnabled){ui.reviewVideo.currentTime=current.trimStart;if(!ui.reviewVideo.paused)ui.reviewVideo.play().catch(()=>{});}
  else ui.reviewVideo.pause();
 }
});
ui.reviewVideo.addEventListener('ended',()=>{if(hasVideo(current)&&!comparison.active&&loopEnabled){ui.reviewVideo.currentTime=current.trimStart;ui.reviewVideo.play().catch(()=>{});}});
function reviewAt(time){
 if(!hasVideo(current)){toast('本机视频已清理，分析记录仍保留。');return;}
 comparison.pause();
 ui.reviewVideo.removeAttribute('poster');
 ui.reviewVideo.currentTime=current.trimStart+Math.min(Math.max(time,0),current.trimEnd-current.trimStart);
 ui.reviewVideo.pause();
 ui.reviewVideo.scrollIntoView?.({block:'nearest'});
}
function appendText(parent,tag,text,className=''){const el=document.createElement(tag);el.textContent=typeof text==='string'?text:JSON.stringify(text);if(className)el.className=className;parent.append(el);return el;}
function renderComparison(){
 comparison.render(current,records);ui.compareSection.hidden=!comparePrevious||!current||analysisBusy;
 if(comparePrevious&&!ui.reviewView.hidden&&!analysisBusy)comparison.open();
}
function renderStageObservations(parent,stages){
 for(const stage of stages){
  const row=document.createElement('div');row.className='observation';const head=document.createElement('div');head.className='observation-head';
  appendText(head,'strong',stage.phase);
  const t=stage.time;if(typeof t==='number'&&Number.isFinite(t)){const button=appendText(head,'button','回看 '+t.toFixed(2)+'s','time-link');button.onclick=()=>reviewAt(t);}
  row.append(head);appendText(row,'p',stage.analysis);parent.append(row);
 }
}
function renderCoachingProgress(parent){
 const progress=getTrainingProgress(current,records),panel=document.createElement('section');panel.className='training-progress';
 appendText(panel,'strong','本组同一检查标准');
 if(progress.reviewed){
  appendText(panel,'p','已核对 '+progress.reviewed+' 次：做到 '+progress.done+' · 部分 '+progress.partial+' · 尚未 '+progress.notYet+' · 未确认 '+progress.uncertain);
  if(progress.consecutiveDone>1)appendText(panel,'p','当前标准连续 '+progress.consecutiveDone+' 次做到，继续观察能否稳定重复。','progress-note');
  else if(progress.done===1)appendText(panel,'p','一次做到只代表这次符合检查标准，还需在后续练习中观察稳定性。','progress-note');
 }else appendText(panel,'p','已建立本轮观察标准，下一跳开始核对同一点。');
 appendText(panel,'small','学习阶段由你选择；不会因一次做到而自动进阶。');parent.append(panel);
}
function renderPracticeFeeling(parent){
 const record=current,section=document.createElement('section');section.className='practice-feeling';
 appendText(section,'strong','这次练习感觉如何？');appendText(section,'small','选填，供下一跳调整练习方式；不作为画面中的事实。');
 const buttons=document.createElement('div');buttons.className='feeling-options';
 for(const [value,label] of [['easier','更容易'],['same','没区别'],['harder','更难']]){
  const button=appendText(buttons,'button',label);button.type='button';button.setAttribute('aria-pressed',String(record.practiceFeeling===value));button.disabled=analysisBusy;
  button.onclick=async()=>{
   if(trainingIsBusy()||record!==current)return;
   if(record.practiceFeeling===value)delete record.practiceFeeling;else record.practiceFeeling=value;
   await persistRecord(record);if(current===record)renderAnalysis();
  };
 }
 section.append(buttons);parent.append(section);
}
function renderAnalysis() {
 renderComparison();
 const result=ui.analysisResult;result.replaceChildren();
 const data=current?.analysis;result.hidden=!data;ui.analysisIdle.hidden=!!data;ui.exportReportBtn.disabled=!data;
 ui.analyzeBtn.textContent=data?'重新分析这一跳':'分析这一跳';
 if(!data)return;
 const a=data.analysis;
 if([2,3,4,5,6,7].includes(a?.schemaVersion)&&a.nextJump){
  const coached=a.schemaVersion===7&&a.coaching;
  if(coached&&a.coaching.positive){
   const positive=document.createElement('section');positive.className='positive-observation';appendText(positive,'small','这一跳可以保留的表现');appendText(positive,'p',a.coaching.positive.observation);
   const t=a.coaching.positive.time;if(typeof t==='number'&&Number.isFinite(t)){const button=appendText(positive,'button','回看 '+t.toFixed(2)+'s','time-link');button.onclick=()=>reviewAt(t);}result.append(positive);
  }
  if([3,4,5,6,7].includes(a.schemaVersion)&&Array.isArray(a.stages)){
   if(coached){const details=document.createElement('details');details.className='stage-details';appendText(details,'summary','展开四阶段观察');renderStageObservations(details,a.stages);result.append(details);}
   else renderStageObservations(result,a.stages);
  }
  const prior=current.trainingContext?.previousFocus;
  const followUpLabels={done:'已做到',partial:'部分做到',not_yet:'尚未做到',uncertain:'暂时无法判断'};
  if(a.focusRelation==='different')appendText(result,'p','本跳动作类型已变化，已重新选择训练重点。','action-change-note');
  if(prior&&a.focusRelation!=='different'&&a.followUp&&followUpLabels[a.followUp.status]){
   const panel=document.createElement('section');panel.className='followup-card';
   appendText(panel,'small','上次训练重点');appendText(panel,'p',prior.instruction,'followup-goal');
   appendText(panel,'p','检查标准：'+prior.check,'followup-check');
   appendText(panel,'strong','这一跳：'+followUpLabels[a.followUp.status],'followup-status '+a.followUp.status);
   appendText(panel,'p',a.followUp.observation);
   const t=a.followUp.time;
   if(typeof t==='number'&&Number.isFinite(t)){const button=appendText(panel,'button','回看 '+t.toFixed(2)+'s','time-link');button.onclick=()=>reviewAt(t);}
   result.append(panel);
  }
  appendText(result,'h3','总体分析');
  const next=a.nextJump,box=document.createElement('div');box.className='focus-box';
  appendText(box,'small','下一跳，只做这一件事');appendText(box,'p',next.instruction);result.append(box);
  appendText(result,'p',next.reason);
  const t=next.time;if(typeof t==='number'&&Number.isFinite(t)){const button=appendText(result,'button','回看 '+t.toFixed(2)+'s','time-link');button.onclick=()=>reviewAt(t);}
  appendText(result,'p','回来检查：'+next.check);
  if(coached){
   const method=a.coaching.method;
   if(method){const practice=document.createElement('section');practice.className='practice-method';appendText(practice,'small','本次练习方式');appendText(practice,'h4',method.title);appendText(practice,'p',method.description);if(method.skillTheme)appendText(practice,'p','观察主题：'+method.skillTheme,'method-theme');result.append(practice);}
   renderCoachingProgress(result);renderPracticeFeeling(result);
  }
 }else{
  appendText(result,'p','这是一份旧版报告，重新分析即可生成下一跳的单点建议。');
 }
 if(current.keyframes?.length){const strip=document.createElement('div');strip.className='keyframes';for(const frame of current.keyframes){const btn=document.createElement('button');btn.className='keyframe';const img=document.createElement('img');img.src=frame.dataUrl;img.alt=frame.time.toFixed(2)+'秒画面';appendText(btn,'span',frame.time.toFixed(2)+'s');btn.prepend(img);btn.onclick=()=>reviewAt(frame.time);strip.append(btn);}result.append(strip);}
 const u=data.usage||{};appendText(result,'div',data.model+(data.frameCount?' · '+data.frameCount+' 张画面':'')+'\n'+(u.total_tokens?u.total_tokens.toLocaleString()+' Token · ':'')+(Number.isFinite(data.estimatedCostCny)?'标价估算 ¥'+data.estimatedCostCny.toFixed(4)+'（免费额度抵扣前）':'未配置此模型单价，费用以百炼账单为准'),'usage');
}
async function prepareAnalysisDetector(signal) {
 let model=analysisDetector;
 if(!model){
  let timer,onAbort;
  try{
   if(signal.aborted)throw new DOMException('Aborted','AbortError');
   model=await Promise.race([loadAnalysisDetector(),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),8000);}),new Promise((_,reject)=>{onAbort=()=>reject(new DOMException('Aborted','AbortError'));signal.addEventListener('abort',onAbort,{once:true});})]);
  }catch(error){if(error.name==='AbortError')throw error;return null;}
  finally{clearTimeout(timer);if(onAbort)signal.removeEventListener('abort',onAbort);}
 }
 return model||null;
}
async function extractFrames(record,signal) {
 // Person visibility guides sample density only. A first detection can be
 // well after takeoff and must never redefine the playback/report origin.
 const start=record.trimStart,end=record.trimEnd,duration=clipDuration(start,end);
 if(duration<0.5||duration>60)throw new Error('请选择 0.5 至 60 秒的片段。');
 const reader=await openVideoReader(record.blob,{signal}),v=reader.video;
 try {
  const localDetector=await prepareAnalysisDetector(signal);
  const detectPersons=localDetector?createAnalysisPersonDetector(localDetector,{createCanvas:()=>document.createElement('canvas')}):undefined;
  return await prepareAnalysisFrames(v,{start,end,signal,seek:seekVideo,maxBodyBytes:MAX_BODY_BYTES,maxFrameBytes:MAX_FRAME_BYTES,
   detectPersons,
   onProgress:({phase,completed,total})=>{
    const labels={scout:'正在定位重点区间',locate:'正在定位人物范围',encode:'正在抽取与裁剪画面'};
    ui.progressTitle.textContent=labels[phase];ui.progressDetail.textContent=completed+' / '+total+' · 在本机处理，原片不上传。';
    const ranges={scout:[0,15],locate:[15,20],encode:detectPersons?[35,20]:[15,40]},[base,span]=ranges[phase];
    ui.analysisMeter.value=Math.max(ui.analysisMeter.value,Math.round(base+span*completed/total));
   }});
 }finally{reader.dispose();}
}
async function analyzeCurrent() {
 if(!hasVideo(current)){toast('本机视频已清理，无法重新分析。');return;}
 if(!current||analysisBusy||armed||processing||finishing){if(armed||processing||finishing)toast('请先结束拍摄并等待保存完成。');return;}
 if(readTrim(current).changed){toast('起止时间有修改，请先点击「应用片段」再分析。');return;}
 if(!apiKey){showSettings();toast('先填写自己的百炼模型 Key，再点击分析。');return;}
 const record=current,jumpIntent=normalizeJumpIntent(record.jumpIntent),attentionForRun=attention.trim();
 if(!autoAnalyze){
  const contextNotice=jumpIntent||attentionForRun||record.trainingSession?'复盘请求也会发送填写的学习参考。':'';
  if(!confirm('本次会将同组抽取画面直接发送至阿里云百炼模型两次，分别识别动作和生成复盘，并产生 API 费用。'+contextNotice+'是否继续？'))return;
 }
 const run=++analysisRun,controller=new AbortController(),{signal}=controller;
 const settings={apiKey,model};
 const trainingContext=getTrainingContext({...record,actionMode:'auto'},records);
 analysisController=controller;analysisBusy=true;
 comparison.close();ui.compareSection.hidden=true;
 ui.analysisProgress.hidden=false;ui.analysisIdle.hidden=true;ui.analysisResult.hidden=true;ui.analysisError.hidden=true;
 ui.analyzeBtn.hidden=true;ui.cancelAnalysisBtn.hidden=false;ui.analysisMeter.value=0;
 ui.progressTitle.textContent='正在准备画面';ui.progressDetail.textContent='正在本机读取所选片段。';
 const locked=[ui.jumpAttentionInput,ui.importBtn,ui.deleteClipBtn,ui.applyTrimBtn,ui.trimStart,ui.trimEnd];
 for(const control of locked)control.disabled=true;
 renderCaptureActions();updateHistoryControls();
 let submitted=false;
 try {
  const prepared=await extractFrames({...record},signal);
  if(signal.aborted)throw new DOMException('Aborted','AbortError');
  const {frames,samplingMetadata,preparation}=prepared;
  const data=await analyzeFrames({
   ...settings,frames,samplingMetadata,actionMode:'auto',attention:attentionForRun,
   ...(jumpIntent?{jumpIntent}:{}),duration:clipDuration(record.trimStart,record.trimEnd),previousFocus:trainingContext.previousFocus,
   ...(trainingContext.coachingPlan?{coachingPlan:trainingContext.coachingPlan}:{})
  },{signal,onStage:stage=>{
   submitted=true;
   const recognizing=stage==='recognition';
   ui.progressTitle.textContent=recognizing?'正在识别动作 · 1/2':'正在生成四阶段复盘 · 2/2';
   ui.progressDetail.textContent=frames.length+' 张画面 · '+settings.model+' · 可先慢放回看。';
   ui.analysisMeter.value=recognizing?65:85;
  }});
  if(signal.aborted)throw new DOMException('Aborted','AbortError');
  if(run!==analysisRun)return;
  // The local write is the commit point. Don't offer cancellation during it.
  analysisController=null;ui.cancelAnalysisBtn.hidden=true;
  ui.analysisMeter.value=95;ui.progressTitle.textContent='正在保存复盘';
  ui.progressDetail.textContent='正在写入本机记录。';
  const actionType=data.analysis.recognizedAction?.type||'无法判断';
  const keyframes=selectReviewFrames(frames,data.analysis);
  Object.assign(record,{
   trainingContext,actionMode:'auto',actionType,action:actionType,actionDetail:'',focus:'',keyframes,
   analysis:{...data,preparation,attention:attentionForRun,trainingGoalKey:trainingContext.goalKey}
  });
  const saved=await persistRecord(record);
  ui.analysisMeter.value=100;renderClipMeta(record);updateRecognizedAction(record);renderHistory();
  toast(saved?'这一跳的分析已完成。':'报告未保存，暂留当前页面。请及时导出报告和原片。');
 }catch(err){
  if(run===analysisRun){
   renderTrim(record);
   const message=err.name==='AbortError'?'分析已取消。':err.message;
   ui.analysisError.hidden=false;
   ui.analysisError.textContent=message+(submitted?' 已发出的请求可能产生费用。':'');
   ui.analysisIdle.hidden=!!record.analysis;
  }
 }finally{
  if(run===analysisRun){
   analysisBusy=false;analysisController=null;
   for(const control of locked)control.disabled=false;
   ui.analysisProgress.hidden=true;ui.analyzeBtn.hidden=false;
   renderCaptureActions();updateHistoryControls();renderAnalysis();
  }
 }
}
function download(blob,name){const a=document.createElement('a');const url=URL.createObjectURL(blob);a.href=url;a.download=name;a.rel='noopener';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),300000);}
function updateVideoSaveControls(){
 const available=hasVideo(current);
 let shareable=false;
 if(available)try{shareable=canShareVideo(makeVideoFile(current),navigator);}catch{}
 ui.shareVideoBtn.disabled=!available;
 ui.shareVideoBtn.textContent=shareable?'保存到相册':'下载原片';
 ui.videoSaveHint.textContent=!available?'本机视频已清理，分析记录仍保留。':shareable?'在系统菜单中选择「存储视频」。':'下载的视频保留原始格式和画质。';
}
ui.openCameraBtn.onclick=()=>openCamera().catch(err=>{toast(err.message);status(err.message,true);});
ui.closeCameraBtn.onclick=closeCamera;ui.armBtn.onclick=()=>{
 if(ui.armBtn.disabled)return;
 if(!armed)return armCapture();
 detectionActive=false;
 finishCapture('manual');
};ui.stopBtn.onclick=()=>finishCapture('manual');
ui.cancelBtn.onclick=()=>finishCapture('manual',true);

ui.importBtn.onclick=ui.emptyImportBtn.onclick=()=>ui.fileInput.click();
ui.fileInput.onchange=()=>importVideo(ui.fileInput.files[0]);
ui.captureTab.onclick=()=>setView('capture');
ui.reviewTab.onclick=async()=>{
 if(!current&&records.length)await selectRecord(records[0]);
 setView('review');
};
ui.settingsBtn.onclick=showSettings;ui.howBtn.onclick=()=>ui.helpDialog.showModal();
ui.trainingBtn.onclick=()=>{if(!trainingIsBusy())ui.trainingSetup.showModal();};
ui.attentionBtn.onclick=()=>{if(!ui.attentionBtn.disabled)ui.attentionDialog.showModal();};
document.querySelectorAll('[data-close]').forEach(btn=>btn.onclick=()=>$(btn.dataset.close).close());
ui.settingsForm.onsubmit=e=>{
 e.preventDefault();const value=ui.apiKeyInput.value.trim();
 if(value&&!isValidApiKey(value)){toast('请填写完整的百炼 API Key。');return;}
 if(ui.autoAnalyzeInput.checked&&!value){toast('开启自动分析前，请先填写 API Key。');return;}
 const selectedModel=ui.modelSelect.value;
 if(!getModel(selectedModel)){ui.modelValidation.textContent='请选择免费额度清单中筛选出的视频理解模型。';ui.modelValidation.hidden=false;return;}
 saveSettings({apiKey:value,autoAnalyze:ui.autoAnalyzeInput.checked,model:selectedModel,comparePrevious:ui.comparePreviousInput.checked});ui.apiKeyInput.value='';ui.settingsDialog.close();
 toast(settingsPersisted?(apiKey?'设置已自动保存在本机。':'本地回放模式，无需百炼模型 Key。'):'本机存储不可用，设置暂留当前页面。');
};
ui.clearKeyBtn.onclick=()=>{saveSettings({apiKey:''});ui.apiKeyInput.value='';ui.autoAnalyzeInput.checked=false;toast(settingsPersisted?'密钥已从本机清除，自动分析已关闭。':'当前页面密钥已清除，自动分析已关闭；本机存储不可用，请清理网站数据以确保旧密钥删除。');};
function setReviewSpeed(speed){
 ui.reviewVideo.playbackRate=speed;comparison.setPlaybackRate(speed);
 document.querySelectorAll('[data-speed]').forEach(button=>{const selected=Number(button.dataset.speed)===speed;button.classList.toggle('selected',selected);button.setAttribute('aria-pressed',String(selected));});
}
document.querySelectorAll('[data-speed]').forEach(btn=>btn.onclick=()=>setReviewSpeed(Number(btn.dataset.speed)));
function stepFrame(delta){if(!hasVideo(current))return;comparison.pause();ui.reviewVideo.pause();ui.reviewVideo.removeAttribute('poster');ui.reviewVideo.currentTime=Math.min(current.trimEnd-.01,Math.max(current.trimStart,ui.reviewVideo.currentTime+delta/60));}
ui.prevFrameBtn.onclick=()=>stepFrame(-1);ui.nextFrameBtn.onclick=()=>stepFrame(1);
ui.loopBtn.onclick=()=>{loopEnabled=!loopEnabled;ui.loopBtn.setAttribute('aria-pressed',String(loopEnabled));ui.loopBtn.classList.toggle('selected',loopEnabled);};ui.loopBtn.classList.add('selected');
ui.nextJumpBtn.onclick=()=>{
 if(ui.nextJumpBtn.disabled)return;
 setView('capture');window.scrollTo({top:0,behavior:'instant'});
 ui.captureTitle?.focus?.({preventScroll:true});
 return armCapture();
};
ui.analyzeBtn.onclick=analyzeCurrent;ui.cancelAnalysisBtn.onclick=()=>analysisController?.abort();
async function editHistory(operation,write){
 // Use the same lock as import and capture until IndexedDB commits and the
 // selected record has been refreshed. A late analysis must not revive a deletion.
 processing=operation;setCaptureControls(false);updateHistoryControls();
 ui.deleteClipBtn.disabled=ui.applyTrimBtn.disabled=ui.analyzeBtn.disabled=true;
 ui.trimStart.disabled=ui.trimEnd.disabled=true;
 try{await write();}
 finally{
  processing=null;setCaptureControls(false);updateHistoryControls();
  ui.deleteClipBtn.disabled=!current;
  ui.trimStart.disabled=ui.trimEnd.disabled=ui.applyTrimBtn.disabled=ui.analyzeBtn.disabled=!hasVideo(current);
 }
}
ui.applyTrimBtn.onclick=async()=>{
 if(!hasVideo(current)||analysisBusy||processing||armed||finishing||batchExportBusy)return;
 const {start,end,changed}=readTrim(current),duration=clipDuration(start,end);
 if(!changed){renderTrim(current);toast('片段范围没有变化。');return;}
 if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end>current.duration||duration<0.5||duration>60){toast('请选择有效片段，时长为 0.5 至 60 秒。');return;}
 if(current.analysis&&!confirm('更改片段会清除本跳的分析报告、练习感受和关键帧，原视频会保留。确定更改？'))return;
 const record=current;
 await editHistory('trim',async()=>{
  record.trimStart=start;record.trimEnd=end;record.contentStart=start;record.contentStartConfirmed=true;
  record.analysis=null;record.keyframes=[];delete record.trainingContext;delete record.practiceFeeling;
  if(record.actionMode==='auto'){record.actionType='待识别动作';record.action='自动识别动作';}
  const saved=await persistRecord(record);
  await selectRecord(record,{internal:true});
  if(saved)toast('分析片段已更新。');
 });
};
ui.jumpActionInput.oninput=renderAttentionIndicator;
ui.jumpMasteryInput.onchange=renderAttentionIndicator;
ui.jumpAttentionInput.oninput=()=>{
 if(!analysisBusy)saveSettings({attention:ui.jumpAttentionInput.value.slice(0,240)});
};
ui.jumpAttentionInput.onchange=async()=>{
 if(!analysisBusy)saveSettings({attention:ui.jumpAttentionInput.value.slice(0,240)});
};
ui.shareVideoBtn.onclick=async()=>{
 if(!hasVideo(current))return;
 try{
  const file=makeVideoFile(current);
  if(!canShareVideo(file,navigator)){download(file,file.name);return;}
  await navigator.share({files:[file],title:'跃练视频'});
 }catch(error){
  if(error.name==='AbortError')toast('已取消保存，视频仍保留在浏览器。');
  else toast('未能导出视频。视频仍保留在浏览器，请重试。');
 }
};
let batchSelection=new Set();
function updateBatchSelection(){
 const available=records.filter(hasVideo);ui.batchSelectAll.checked=available.length>0&&available.every(record=>batchSelection.has(record.id));
 ui.batchSelectAll.indeterminate=batchSelection.size>0&&!ui.batchSelectAll.checked;
 ui.batchSaveBtn.disabled=batchExportBusy||batchSelection.size===0;
 ui.batchExportStatus.textContent='已选 '+batchSelection.size+' / '+available.length+' 个视频';
}
function renderBatchList(){
 ui.batchVideoList.replaceChildren();
 for(const record of records.filter(hasVideo)){
  const label=document.createElement('label');label.className='check-label batch-video-item';
  const input=document.createElement('input');input.type='checkbox';input.checked=batchSelection.has(record.id);input.disabled=batchExportBusy;
  const text=document.createElement('span');text.textContent=new Date(record.createdAt).toLocaleString('zh-CN')+' · '+(record.actionType||'这一跳')+' · '+record.duration.toFixed(1)+' 秒';
  input.onchange=()=>{if(input.checked)batchSelection.add(record.id);else batchSelection.delete(record.id);updateBatchSelection();};
  label.append(input,text);ui.batchVideoList.append(label);
 }
 updateBatchSelection();
}
ui.batchExportBtn.onclick=()=>{
 if(armed||processing||finishing||analysisBusy||batchExportBusy){toast('请先完成当前拍摄或分析，再批量导出。');return;}
 batchSelection=new Set(records.filter(hasVideo).map(record=>record.id));ui.batchDeleteInput.checked=false;renderBatchList();ui.batchExportDialog.showModal();
};
ui.batchCloseBtn.onclick=()=>{if(!batchExportBusy)ui.batchExportDialog.close();};
ui.batchExportDialog.addEventListener('cancel',event=>{if(batchExportBusy)event.preventDefault();});
ui.batchSelectAll.onchange=()=>{batchSelection=new Set(ui.batchSelectAll.checked?records.filter(hasVideo).map(record=>record.id):[]);renderBatchList();};
async function refreshAfterDeletion(deletedIds) {
 comparison.close();
 records=records.filter(record=>!deletedIds.has(record.id));
 batchSelection=new Set([...batchSelection].filter(id=>!deletedIds.has(id)));
 ui.batchVideoList.replaceChildren();
 const next=records.find(record=>record.id===current?.id)||records[0];
 if(next)await selectRecord(next,{internal:true});
 else {
  current=null;comparison.render(null,[]);ui.compareSection.hidden=true;
  ui.reviewVideo.onloadedmetadata=null;
  if(currentUrl){URL.revokeObjectURL(currentUrl);currentUrl=null;}
  ui.reviewVideo.pause();ui.reviewVideo.removeAttribute('src');ui.reviewVideo.removeAttribute('poster');ui.reviewVideo.load();
  ui.actionEvidenceList.replaceChildren();ui.actionEvidencePanel.hidden=true;
  ui.recognizedActionHint.textContent='';ui.clipPlannedAction.textContent='';ui.clipMastery.textContent='';
  ui.reviewContent.hidden=true;ui.reviewEmpty.hidden=false;ui.reviewCount.textContent='0';
  ui.analysisResult.replaceChildren();ui.analysisResult.hidden=true;ui.exportReportBtn.disabled=true;
 }
 renderHistory();
}
async function deleteExportedRecords(items) {
 await dbOp('readwrite',store=>{
  let request;
  for(const record of items)request=store.delete(record.id);
  return request;
 });
 await refreshAfterDeletion(new Set(items.map(record=>record.id)));
}
ui.batchSaveBtn.onclick=async()=>{
 if(batchExportBusy)return;
 const selected=records.filter(record=>batchSelection.has(record.id)&&hasVideo(record)),remove=ui.batchDeleteInput.checked;
 if(!selected.length)return;
 batchExportBusy=true;ui.batchCloseBtn.disabled=true;ui.batchSelectAll.disabled=true;ui.batchDeleteInput.disabled=true;renderBatchList();
 try{
  const result=await exportVideoBatch(selected,{confirmSaved:()=>remove&&confirm('请先确认这 '+selected.length+' 个视频已成功保存到相册。现在删除它们在本机浏览器中的视频、分析和对应记录？'),clearVideos:deleteExportedRecords});
  ui.batchExportDialog.close();toast(result.cleared?'已删除 '+result.cleared+' 条本地记录及对应视频、分析。':'已完成系统导出操作，本机视频仍保留。');
 }catch(error){
  ui.batchExportStatus.textContent=error.name==='AbortError'?'已取消导出，本机视频未删除。':'未完成导出或清理：'+error.message+' 本机视频仍保留，可重试。';
 }finally{batchExportBusy=false;ui.batchCloseBtn.disabled=false;ui.batchSelectAll.disabled=false;ui.batchDeleteInput.disabled=false;ui.batchSaveBtn.disabled=batchSelection.size===0;for(const label of ui.batchVideoList.children)label.children[0].disabled=false;renderHistory();}
};
ui.clearRecordsBtn.onclick=async()=>{
 if(armed||processing||finishing||analysisBusy||batchExportBusy){toast('请先完成当前操作，再清空记录。');return;}
 if(!records.length)return;
 const approved=confirm('确定清空本机全部 '+records.length+' 条训练记录？所有视频、分析和记录都将删除，无法恢复。');
 if(!approved)return;
 await editHistory('delete',async()=>{
  const ids=new Set(records.map(record=>record.id));
  try{await dbOp('readwrite',store=>store.clear());}
  catch{toast('清空失败，请重试。');return;}
  await refreshAfterDeletion(ids);
  toast('本地训练记录已全部清空。');
 });
};
ui.exportReportBtn.onclick=()=>{
 if(!current?.analysis)return;
 const jumpIntent=normalizeJumpIntent(current.jumpIntent);
 const report={createdAt:new Date(current.createdAt).toISOString(),action:current.action,range:{start:current.trimStart,end:current.trimEnd},...current.analysis,trainingContext:current.trainingContext||null,trainingSession:normalizeTrainingSession(current.trainingSession),trainingJoinedAt:current.trainingJoinedAt??null,practiceFeeling:current.practiceFeeling??null,...(jumpIntent?{jumpIntent}:{})};
 download(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}),'跃练-动作分析.json');
};
ui.deleteClipBtn.onclick=async()=>{
 if(!current||analysisBusy||processing||armed||finishing||batchExportBusy)return;
 if(!confirm('删除这一跳在当前浏览器中的视频和分析？'))return;
 const record=current;
 await editHistory('delete',async()=>{
  try{await dbOp('readwrite',store=>store.delete(record.id));}
  catch{
   if(record.persisted){toast('删除失败，本跳仍保留，请重试。');return;}
   toast('仅移除了当前页面的记录，未能确认本机存储中的删除结果。');
  }
  await refreshAfterDeletion(new Set([record.id]));
 });
};
document.addEventListener('visibilitychange',()=>{if(document.hidden){comparison.pause();releaseAwake();detectionActive=false;if(armed)finishCapture('interrupted');else closeCamera();}else if(keepScreenAwake)keepAwake();});
window.addEventListener('pagehide',()=>{comparison.close();releaseAwake();detectionActive=false;if(armed)finishCapture('interrupted');if(stream&&!armed)closeCamera();});
window.addEventListener('pageshow',()=>{if(keepScreenAwake&&!document.hidden)keepAwake();if(current&&comparePrevious&&!ui.reviewView.hidden&&!analysisBusy)renderComparison();});
window.addEventListener('beforeunload',event=>{if(armed||analysisBusy||processing||finishing){event.preventDefault();event.returnValue='';}});
window.addEventListener('unhandledrejection',event=>{console.warn('An operation could not complete.');});
initializeHistory();

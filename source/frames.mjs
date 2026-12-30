// 优先相信呈现序号。缺号时媒体时间只用于视频回调，绝不以播放时钟驱动跟踪。
export function fresh(last,meta) {
  for(const key of ['presentedFrames','mediaTime']){
    if(Number.isFinite(meta?.[key]))return !Number.isFinite(last[key])||meta[key]>last[key]
  }
  return false
}

export function observeVideo(video,track,stats,interrupt,timeout){
  const controller=new AbortController()
  const on=(target,event,fn)=>target.addEventListener(event,fn,{signal:controller.signal})
  const clock=()=>performance.now()
  const count=()=>{
    const q=video.getVideoPlaybackQuality?.()
    return q ? q.totalVideoFrames-q.droppedVideoFrames : video.webkitDecodedFrameCount
  }
  const probe=Object.assign(document.createElement('canvas'),{width:16,height:12})
    .getContext('2d',{willReadFrequently:true})
  const samples={}
  let stillSince=clock(), frozen=false
  function changed(key){
    const pixels=samples[key]
    probe.drawImage(video,0,0,16,12)
    const data=probe.getImageData(0,0,16,12).data
    const different=pixels && data.some((x,i)=>x!==pixels[i])
    samples[key]=data
    return different
  }
  const media=stats.media={events:{},checks:0,moving:0,visible:0,callbacks:0,problems:{}}
  let id, mode, process, previous={}, last=clock(), callback, sampled=count(), observed=sampled
  let activity=last, blocked='', fallbackPixels=false, suspended=false, resumed=last
  function mediaError(){
    if(track.readyState==='ended'||video.ended)return '视频流已结束'
    if(track.muted)return '摄像头轨道静音'
    if(video.paused)return '视频未播放'
    if(video.readyState<2)return '等待视频数据'
    return ''
  }
  function unavailable(){
    return mediaError() || (frozen?'视频画面无变化，请移动相机':'')
  }
  function block(reason){
    if(unavailable())suspended=true
    if(reason===blocked)return
    blocked=media.problem=reason
    media.problems[reason]=(media.problems[reason]??0)+1
    media.interruptions=(media.interruptions??0)+1
    interrupt(reason)
  }
  function event(e){
    media.events[e.type]=(media.events[e.type]??0)+1
    media.event=e.type
    const reason=unavailable()
    media.muted=track.muted
    media.track=track.readyState
    if(reason)block(reason)
  }
  for(const name of ['playing','waiting','stalled','pause','ended'])on(video,name,event)
  for(const name of ['mute','unmute','ended'])on(track,name,event)
  function cancel(){
    if(mode==='rvfc')video.cancelVideoFrameCallback?.(id)
    if(mode==='raf')cancelAnimationFrame(id)
    mode=null
  }
  function schedule(){
    if(mode==='rvfc')id=video.requestVideoFrameCallback(receive)
    if(mode==='raf')id=requestAnimationFrame(poll)
  }
  function fallback(reason,usePixels){
    cancel()
    fallbackPixels=usePixels
    media.fallback=reason
    media.fallbackAt=clock()
    media.switches=(media.switches??0)+1
    media.mode=mode='raf'
    schedule()
  }
  function sample(t,n,meta){
    if(!blocked&&t-last>timeout)block('采样超时')
    suspended=false
    last=activity=t
    sampled=n
    blocked=media.problem=''
    stats.captureMs=t
    stats.mediaTime=meta?.mediaTime??null
    stats.frames++
    process(t)
  }
  function receive(now,meta){
    if(mode!=='rvfc')return
    const t=clock(), n=count()
    media.callbacks++
    media.intervalMs=t-(callback??last)
    media.maxIntervalMs=Math.max(media.maxIntervalMs??0,media.intervalMs)
    callback=t
    media.captureTime=meta?.captureTime??null
    media.presentedFrames=meta?.presentedFrames??null
    media.mediaTime=meta?.mediaTime??null
    const reason=unavailable()
    if(reason)block(reason)
    else if(fresh(previous,meta)){
      if(Number.isFinite(previous.presentedFrames)&&Number.isFinite(meta.presentedFrames))
        stats.skipped+=Math.max(0,meta.presentedFrames-previous.presentedFrames-1)
      for(const k of ['presentedFrames','mediaTime']){
        if(Number.isFinite(meta[k]))previous[k]=meta[k]
      }
      sample(t,n,meta)
    }else stats.duplicates++
    schedule()
  }
  function poll(){
    if(mode!=='raf')return
    const n=count(),reason=unavailable()
    if(reason)block(reason)
    else if(fallbackPixels?changed('poll'):n>sampled)sample(clock(),n)
    else stats.duplicates++
    schedule()
  }
  const watcher=setInterval(()=>{
    const t=clock(),n=count()
    const error=mediaError()
    const different=!error&&changed('watch')
    if(error||different)stillSince=t
    frozen=t-stillSince>2*timeout
    const reason=unavailable()
    Object.assign(media,{width:video.videoWidth,height:video.videoHeight,muted:track.muted,
      track:track.readyState,ready:video.readyState,currentTime:video.currentTime,count:n,
      callbackAgeMs:callback==null?null:t-callback,sampleAgeMs:t-last})
    const advanced=Number.isFinite(n)&&n>observed
    observed=n
    const motion=!reason && (advanced || different)
    if(different)media.changes=(media.changes??0)+1
    media.stillMs=t-stillSince
    if(motion)activity=t
    if(media.mode==='raf')media.evidence=fallbackPixels?'像素变化':'帧计数'
    media.checks++
    if(!error&&video.videoWidth&&video.videoHeight&&video.clientWidth&&video.clientHeight)
      media.visible++
    if(!reason&&t-activity<timeout&&(media.callbacks||motion||media.moving))media.moving++
    if(reason)return block(reason)
    if(!process){
      if(t-activity>=timeout)block('未检测到视频新帧')
      else if(motion&&blocked){
        blocked=media.problem=''
        interrupt('')
      }
      return
    }
    // 媒体不可用期间主动跳过了采样，恢复后给首个回调一个完整超时窗口。
    if(suspended){
      suspended=false
      resumed=t
      block('等待恢复采样')
    }
    if(t-Math.max(last,resumed)<=timeout)return
    block(t-activity>=timeout?'未检测到视频新帧':'视频更新，采样停顿')
    if(!motion)return
    if(mode==='rvfc'){
      // 计数可能在 WASM 加载时已前进，切换后只处理新的呈现帧。
      if(advanced&&!(n>sampled))sampled=n
      fallback(callback==null||t-callback>timeout?'视频帧回调停滞':'帧元数据停滞',!advanced)
    }
    else if(!fallbackPixels&&!advanced)fallbackPixels=true
  },150)
  return {
    start(fn){
      process=fn
      last=clock()
      sampled=observed=count()
      if(typeof video.requestVideoFrameCallback==='function'){
        media.mode=mode='rvfc'
        schedule()
      }else fallback('无视频帧回调',!Number.isFinite(count()))
    },
    unavailable,
    stop(){
      controller.abort()
      clearInterval(watcher)
      cancel()
    }
  }
}

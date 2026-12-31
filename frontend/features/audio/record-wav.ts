// 对白不接受 M4A；直接录制 WAV，保留原始采样率。
export async function recordWav(stream:MediaStream, save:(file:File)=>void) {
  const context=new AudioContext();
  try {
    await context.audioWorklet.addModule("/dialogue-recorder.js");
    await context.resume();
    const source=context.createMediaStreamSource(stream);
    const node=new AudioWorkletNode(context,"dialogue-recorder",{numberOfOutputs:0});
    const chunks:ArrayBuffer[]=[];
    const rate=context.sampleRate;
    let samples=0,closed=false;
    function stop(discard=false) {
      if(closed)return;
      closed=true;
      node.port.close();
      source.disconnect();
      stream.getTracks().forEach(t=>t.stop());
      void context.close();
      if(discard)return;
      const header=new DataView(new ArrayBuffer(44));
      function tag(offset:number,value:string) {
        for(let i=0;i<4;i++)header.setUint8(offset+i,value.charCodeAt(i));
      }
      tag(0,"RIFF");tag(8,"WAVE");tag(12,"fmt ");tag(36,"data");
      header.setUint32(4,36+samples*2,true);
      header.setUint32(16,16,true);
      header.setUint16(20,1,true);
      header.setUint16(22,1,true);
      header.setUint32(24,rate,true);
      header.setUint32(28,rate*2,true);
      header.setUint16(32,2,true);
      header.setUint16(34,16,true);
      header.setUint32(40,samples*2,true);
      save(new File(samples?[header,...chunks]:[],`录音-${Date.now()}.wav`,{type:"audio/wav"}));
    }
    node.port.onmessage=({data}:{data:Int16Array})=>{
      const block=data.slice(0,rate*30-samples);
      chunks.push(block.buffer);
      samples+=block.length;
      if(samples>=rate*30)stop();
    };
    source.connect(node);
    return stop;
  }catch(error){
    void context.close();
    throw error;
  }
}

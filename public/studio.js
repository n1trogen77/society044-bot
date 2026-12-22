/* One transparent WebGL renderer shared by the public and terminal views.
   The head, ears and shoulders are ellipsoids. Fur grows along their normals. */
const StudioBear = (() => {
  const surface = document.createElement('canvas');
  let gl;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const instances = new Map();
  const question = ['01110','11011','00001','00011','00110','00000','00100'];
  let seed = 443;
  function random() {
    seed = seed * 16807 % 2147483647;
    return seed / 2147483647;
  }
  const portrait=document.body.dataset.design==='hybrid';
  const pivot=portrait ? .323 : .205;
  const shapes = portrait ? [
    // Broader shoulders, inset ears and a slightly flattened, full-cheeked head.
    [0,-1.03,-.19,.924,.743,.58,44000,0,.54],
    [-.436,.708,-.10,.188,.19,.16,6600,1,1],
    [.436,.708,-.10,.188,.19,.16,6600,1,1],
    [0,pivot,0,.555,.49,.517,48000,1,.90]
  ] : [
    // centre, radii, number of hairs, head rotation
    [0,-1.23,-.19,.91,.76,.62,36000,0],
    [-.61,.64,-.11,.255,.255,.205,8400,1],
    [.61,.64,-.11,.255,.255,.205,8400,1],
    [0,.205,0,.687,.675,.635,56000,1]
  ];
  function marked(x,y,z) {
    if (z < .32) return false;
    const unit=portrait ? .078 : .102;
    const u = x / unit, v = y / unit;
    return (Math.abs(u)<1.72 && v>2.42 && v<3.52)
      || (u>-2.37 && u<-.99 && v>1.41 && v<2.88)
      || (u>.99 && u<2.37 && v>.20 && v<2.88)
      || (u>.11 && u<1.78 && v>-.64 && v<.57)
      || (Math.abs(u)<.61 && v>-1.55 && v<.08)
      || (Math.abs(u)<.58 && v>-3.52 && v<-2.37);
  }
  function geometry() {
    const mesh = [], hairs = [];
    for (const [cx,cy,cz,rx,ry,rz,count,head,exponent=1] of shapes) {
      const signed=(v,e)=>Math.sign(v)*Math.pow(Math.abs(v),e);
      function vertex(buffer,x,y,z,tone,tip=0) {
        const px=signed(x,exponent)*rx, py=signed(y,exponent)*ry, pz=signed(z,exponent)*rz;
        if(exponent!==1){
          const nx=signed(x,2-exponent)/rx, ny=signed(y,2-exponent)/ry, nz=signed(z,2-exponent)/rz;
          const norm=Math.hypot(nx,ny,nz);
          x=nx/norm; y=ny/norm; z=nz/norm;
        }
        const length = portrait ? (head ? .038 : .044) : (head ? .048 : .046);
        const white = marked(px,py,pz) && cy===pivot;
        const fuzz = tip*length;
        buffer.push(cx+px+fuzz*(x+random()*.6-.3),
          cy+py+fuzz*(y-.24+random()*.6-.3),cz+pz+fuzz*z,
          x,y,z,tone,white?1:0,head);
      }
      function point(i,j) {
        const a=i*Math.PI/32, b=j*Math.PI/32;
        vertex(mesh,Math.sin(a)*Math.cos(b),Math.cos(a),Math.sin(a)*Math.sin(b),.58);
      }
      for(let i=0;i<32;i++) for(let j=0;j<64;j++) {
        point(i,j); point(i+1,j); point(i,j+1);
        point(i,j+1); point(i+1,j); point(i+1,j+1);
      }
      for(let i=0;i<count;i++) {
        let y=random()*2-1, r=Math.sqrt(1-y*y), a=random()*Math.PI*2;
        let x=r*Math.cos(a), z=r*Math.sin(a);
        // Redistribute strands over the flat front of the torso.
        if(portrait&&!head&&i%3!==0){
          x=signed(random()*2-1,1/exponent);
          y= Math.pow(random(),1/exponent);
          if(x*x+y*y>=1){i--;continue;}
          z=Math.sqrt(1-x*x-y*y);
        }
        const sheen=.52+random()**3*1.02;
        vertex(hairs,x,y,z,.32);
        vertex(hairs,x,y,z,sheen,.42+random()*.83);
      }
    }
    const data=new Float32Array(mesh.length+hairs.length);
    data.set(mesh); data.set(hairs,mesh.length);
    return { data, triangles:mesh.length/9, strands:hairs.length/9 };
  }
  function renderer() {
    if(!gl) return null;
    seed = 443;
    const program=gl.createProgram();
    function shader(type,code) {
      const part=gl.createShader(type);
      gl.shaderSource(part,code);
      gl.compileShader(part);
      if(!gl.getShaderParameter(part,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(part));
      gl.attachShader(program,part);
    }
    shader(gl.VERTEX_SHADER,`
      attribute vec3 position, normal, material;
      uniform vec4 pose;
      uniform vec3 tint;
      varying vec3 color;
      mat2 rotate(float a){return mat2(cos(a),sin(a),-sin(a),cos(a));}
      void main(){
        vec3 p=position, n=normal;
        float turn=pose.x*mix(.18,1.,material.z);
        p.xz=rotate(turn)*p.xz; n.xz=rotate(turn)*n.xz;
        p.y-=${pivot};
        p.yz=rotate(pose.y*material.z)*p.yz;
        n.yz=rotate(pose.y*material.z)*n.yz;
        p.y+=${pivot}+pose.z*material.z;
        gl_Position=vec4(p.xy,-p.z*.5,1.);
        float key=max(0.,dot(n,normalize(vec3(-.72,.92,.48))));
        float edge=pow(1.-clamp(n.z,0.,1.),3.);
        float rim=max(0.,dot(n,normalize(vec3(.86,.64,-.29))));
        float ao=mix(${portrait?'.58+smoothstep(.08,.75,abs(p.x))*.42':'.32+smoothstep(.15,.83,abs(p.x))*.68'},1.,material.z);
        float light=(.092+.245*key+.52*edge*(.57+.43*n.y)+.41*pow(rim,5.))*ao;
        vec3 silver=vec3(.95,.97,1.)*light;
        float wave=smoothstep(-.25,.25,pose.w+p.y*.47-p.x*.28+.08*sin(p.x*7.));
        vec3 fur=mix(silver,tint*(.16+light*1.55),wave);
        color=mix(fur*material.x,vec3(.87+.16*material.x),material.y);
      }`);
    shader(gl.FRAGMENT_SHADER,`
      precision mediump float;
      varying vec3 color;
      void main(){gl_FragColor=vec4(color,1.);}`);
    gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    const model=geometry();
    gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER,model.data,gl.STATIC_DRAW);
    ['position','normal','material'].forEach((name,index)=>{
      const loc=gl.getAttribLocation(program,name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc,3,gl.FLOAT,false,36,index*12);
    });
    const pose=gl.getUniformLocation(program,'pose'), tint=gl.getUniformLocation(program,'tint');
    return (size,x,y,bob,tone,progress)=>{
      if(surface.width!==size) surface.width=surface.height=size;
      gl.viewport(0,0,size,size);
      gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
      gl.uniform4f(pose,x,y,bob,tone?progress*2-1:-1);
      gl.uniform3fv(tint,tone===1?[.08,1,.62]:[1,.12,.19]);
      gl.drawArrays(gl.TRIANGLES,0,model.triangles);
      gl.drawArrays(gl.LINES,model.triangles,model.strands);
    };
  }
  // Keep the large fur buffers out of the landing page. Initialise on first visible portrait.
  let draw;
  function initPortrait() {
    gl = surface.getContext('webgl', { alpha:true, antialias:true, premultipliedAlpha:true });
    try { draw=renderer(); } catch(error) { draw=null; console.warn(error.message); }
  }
  // Draw a transparent, shaded portrait on devices with WebGL disabled.
  function fallback(ctx,size,tone,turn) {
    ctx.save();
    ctx.scale(size/2,size/2);
    ctx.translate(1,1);
    const light=tone===1?'#25d692':tone===2?'#e34352':'#67696f';
    for(const [x,y,,rx,ry] of shapes) {
      const gradient=ctx.createRadialGradient(x-.32*rx,-y-.58*ry,0,x,-y,rx);
      gradient.addColorStop(0,light);
      gradient.addColorStop(.85,'#101116');
      gradient.addColorStop(1,light);
      ctx.beginPath();
      if(portrait&&y<0&&ctx.roundRect)ctx.roundRect(x-rx,-y-ry,rx*2,ry*2,.4);
      else ctx.ellipse(x,-y,rx,ry,0,0,Math.PI*2);
      ctx.fillStyle=gradient; ctx.fill();
    }
    ctx.fillStyle='white';
    question.forEach((row,i)=>[...row].forEach((v,j)=>{
      const cell=portrait ? .078 : .1;
      if(v==='1')ctx.fillRect((j-2.5)*cell-turn*.45,(i-3.5)*cell-pivot,cell+.002,cell+.002);
    }));
    ctx.restore();
  }
  let frame=0, last=0;
  function wake() {
    if(!frame) frame=requestAnimationFrame(tick);
  }
  const observer=new IntersectionObserver(entries=>{
    for(const entry of entries) {
      const item=instances.get(entry.target);
      if(item) { item.visible=entry.isIntersecting; item.dirty=true; }
    }
    wake();
  });
  function mount(el,tone=0,delay=0) {
    let item=instances.get(el);
    if(!item) {
      const canvas=document.createElement('canvas');
      canvas.setAttribute('aria-hidden','true');
      el.replaceChildren(canvas);
      el.classList.add('sculpture');
      item={canvas,ctx:canvas.getContext('2d'),yaw:0,pitch:0,target:0,tilt:0,visible:false};
      instances.set(el,item);
      observer.observe(el);
      el.addEventListener('pointermove',event=>{
        const box=el.getBoundingClientRect();
        item.target=(.5-(event.clientX-box.left)/box.width)*1.24;
        item.tilt=((event.clientY-box.top)/box.height-.5)*.45;
        wake();
      });
      const reset=()=>{item.target=item.tilt=0;};
      for(const name of ['pointerleave','pointerup','pointercancel']) el.addEventListener(name,reset);
    }
    item.tone=tone;
    item.start=performance.now()+(tone?delay:-1100);
    item.dirty=true;
    wake();
  }
  function tick(now) {
    frame=0;
    if(now-last<32){wake();return;}
    last=now;
    const still=reduced.matches||document.body.classList.contains('still');
    for(const [el,item] of instances) {
      if(!el.isConnected){observer.unobserve(el);instances.delete(el);continue;}
      if(!item.visible)continue;
      const size=Math.min(1080,Math.round(el.clientWidth*Math.max(1.5,Math.min(devicePixelRatio,2))));
      if(!size)continue;
      const progress=still?1:Math.min(1,Math.max(0,(now-item.start)/1100));
      const animate=!still&&(el.clientWidth>90||progress<1);
      if(!animate&&!item.dirty&&item.canvas.width===size)continue;
      const t=still?0:now*.001;
      item.yaw+=((still?0:item.target)-item.yaw)*.16;
      item.pitch+=((still?0:item.tilt)-item.pitch)*.16;
      const x=still?0:item.yaw+.17*Math.sin(t*.95),y=still?0:item.pitch+.045*Math.sin(t*1.4);
      if(item.canvas.width!==size)item.canvas.width=item.canvas.height=size;
      item.ctx.clearRect(0,0,size,size);
      if(draw===undefined)initPortrait();
      if(draw&&!gl.isContextLost()){
        draw(size,x,y,.016*Math.sin(t*1.8),item.tone,progress);
        item.ctx.drawImage(surface,0,0);
      }else fallback(item.ctx,size,item.tone,x);
      item.dirty=progress<1;
      if(animate)wake();
    }
  }
  function refresh(){instances.forEach(item=>item.dirty=true);wake();}
  surface.addEventListener('webglcontextlost',event=>{event.preventDefault();refresh();});
  surface.addEventListener('webglcontextrestored',()=>{draw=renderer();refresh();});
  reduced.addEventListener('change',refresh);
  window.addEventListener('resize',refresh);
  new MutationObserver(refresh).observe(document.body,{attributes:true,attributeFilter:['class']});
  document.querySelectorAll('[data-bear]').forEach(el=>mount(el));
  return {mount};
})();

// The poster is also the texture for the relief. UVs follow the original artwork
// (top left = 0,0). A travelling wave lifts the chrome separately from the face.
(() => {
  'use strict';
  const scene = document.querySelector('#landing .scene');
  const poster = scene.querySelector('img');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const pointer = matchMedia('(any-pointer: fine)');
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  let draw,
    frame = 0,
    visible = false,
    loaded = false,
    last = 0,
    elapsed = 0;
  let x = 0,
    y = 0,
    targetX = 0,
    targetY = 0;

  const vertex = `
    attribute vec2 uv;
    uniform vec2 gaze;
    uniform float t;
    varying mediump vec2 tex;
    varying mediump vec3 light;
    float droplet(vec2 p,vec2 c,float r) {
      return 1.-smoothstep(r,r+.034,length((p-c)*vec2(1.33,1.)));
    }
    void main() {
      tex=uv;
      float u=uv.x, v=uv.y;
      // The rear curl of the band passes behind the right shoulder.
      float front=.847+.047*smoothstep(.08,.30,u)-.094*smoothstep(.30,.65,u)-.15*smoothstep(.67,.97,u);
      float curl=smoothstep(.57,.85,u)*smoothstep(.37,.56,v);
      float chrome=mix(curl,1.,smoothstep(front-.14,front-.01,v));
      float leftDrop=droplet(uv,vec2(.151,.582),.037);
      float rightDrop=droplet(uv,vec2(.846,.463),.019);
      float tiny=droplet(uv,vec2(.203,.635),.016);
      float beads=leftDrop+tiny+rightDrop;
      chrome*=1.-beads;

      // Sample the height and tangent of two offset, counter-propagating swells.
      float a=12.*u-1.42*t+2.2*v, b=19.*u+.91*t-3.*v;
      float h=.012*sin(a)+.006*sin(b);
      float slope=.144*cos(a)+.114*cos(b);
      float pulse=.016*sin(.84*t+.3)*leftDrop+.012*sin(1.12*t+1.6)*tiny+.014*sin(.96*t+3.1)*rightDrop;
      float head=1.-smoothstep(.53,.79,v);
      float edge=smoothstep(0.,.052,v)*(1.-smoothstep(.94,1.,v));
      vec2 camera=gaze*vec2(.015,.011);
      vec2 pos=uv+camera*(.38+.62*head+.95*beads-1.23*chrome);
      pos+=vec2(.008*cos(a),h)*chrome+vec2(pulse*.28,pulse);
      pos=mix(uv,pos,edge*smoothstep(0.,.06,u)*(1.-smoothstep(.946,1.,u)));

      // Rotate the inclined chrome surface normal and reflect a long overhead softbox.
      float across=clamp((v-front)*9.,-1.,1.);
      vec3 n=normalize(vec3(-slope+.24*cos(7.*u),across,1.));
      vec3 ray=reflect(normalize(vec3((u-.5)*.8-gaze.x*.13,v-.7,-1.)),n);
      float band=max(0.,1.-abs(ray.x*.64+ray.y*.24-.51*sin(.78*t-4.2*u)));
      float gleam=pow(band,12.);
      light=vec3(chrome,gleam,slope);
      gl_Position=vec4(pos.x*2.-1.,1.-2.*pos.y,0.,1.);
    }`;
  const fragment = `
    precision mediump float;
    uniform sampler2D artwork;
    varying mediump vec2 tex;
    varying mediump vec3 light;
    void main() {
      vec3 color=texture2D(artwork,tex).rgb;
      float polish=light.x*smoothstep(.035,.46,color.g);
      color+=polish*(.18*light.y+.18*light.z-.018);
      gl_FragColor=vec4(color,1.);
    }`;

  function createRenderer() {
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false });
    if (!gl) return null;
    const program = gl.createProgram();
    function attach(type, source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    attach(gl.VERTEX_SHADER, vertex);
    attach(gl.FRAGMENT_SHADER, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    const cols = 144,
      rows = 108,
      coords = [],
      indices = [];
    for (let j = 0; j <= rows; j++)
      for (let i = 0; i <= cols; i++) {
        coords.push(i / cols, j / rows);
        if (i < cols && j < rows) {
          const p = j * (cols + 1) + i,
            q = p + cols + 1;
          indices.push(p, p + 1, q, q, p + 1, q + 1);
        }
      }
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(coords), gl.STATIC_DRAW);
    const uv = gl.getAttribLocation(program, 'uv');
    gl.enableVertexAttribArray(uv);
    gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, poster);
    for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
      gl.texParameteri(gl.TEXTURE_2D, axis, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    const gaze = gl.getUniformLocation(program, 'gaze'),
      time = gl.getUniformLocation(program, 't');
    const count = indices.length;
    return (t, x, y) => {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(gaze, x, y);
      gl.uniform1f(time, t);
      gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_SHORT, 0);
    };
  }
  function resize() {
    const width = Math.min(
      poster.naturalWidth,
      Math.round(scene.clientWidth * Math.min(devicePixelRatio, 2)),
    );
    if (width && width !== canvas.width) {
      canvas.width = width;
      canvas.height = Math.round(width * 0.75);
      if (draw && frame) draw(elapsed, x, y);
    }
  }
  function tick(now) {
    const dt = last ? Math.min((now - last) / 1000, 0.065) : 0;
    last = now;
    elapsed += dt;
    const easing = 1 - Math.exp(-dt * 5.8);
    x += (targetX - x) * easing;
    y += (targetY - y) * easing;
    if (draw) draw(elapsed, x, y);
    else scene.style.translate = x * 1.1 + '% ' + y * 0.7 + '%';
    frame = requestAnimationFrame(tick);
  }
  function sync() {
    const active =
      visible && loaded && !document.hidden && !reduced.matches && !document.body.classList.contains('still');
    if (!active) {
      cancelAnimationFrame(frame);
      frame = last = 0;
      canvas.hidden = true;
      scene.classList.remove('lite');
      scene.style.removeProperty('translate');
      return;
    }
    if (frame) return;
    if (draw === undefined) {
      try {
        draw = createRenderer();
      } catch (err) {
        draw = null;
        console.warn('Silver:', err.message);
      }
    }
    if (draw) {
      resize();
      if (!canvas.isConnected) scene.append(canvas);
      draw(elapsed, x, y);
      canvas.hidden = false;
    }
    scene.classList.toggle('lite', !draw);
    frame = requestAnimationFrame(tick);
  }
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    draw = null;
    canvas.hidden = true;
    scene.classList.add('lite');
  });
  canvas.addEventListener('webglcontextrestored', () => {
    draw = undefined;
    cancelAnimationFrame(frame);
    frame = 0;
    sync();
  });
  document.addEventListener(
    'pointermove',
    (event) => {
      if (!frame || !pointer.matches || event.pointerType === 'touch') return;
      targetX = (event.clientX / innerWidth) * 2 - 1;
      targetY = (event.clientY / innerHeight) * 2 - 1;
    },
    { passive: true },
  );
  document.documentElement.addEventListener('pointerleave', () => {
    targetX = targetY = 0;
  });
  document.addEventListener('visibilitychange', sync);
  reduced.addEventListener('change', sync);
  new MutationObserver(sync).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  new ResizeObserver(resize).observe(scene);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  }).observe(scene);
  function ready() {
    loaded = poster.naturalWidth > 0;
    sync();
  }
  if (poster.complete) ready();
  else poster.addEventListener('load', ready, { once: true });
})();

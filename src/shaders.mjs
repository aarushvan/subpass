export const fullscreen_vertex = `#version 300 es
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const starter = `#version 300 es
precision highp float;

uniform vec2 u_resolution;
uniform float u_time;
uniform float u_scale;
out vec4 fragColor;

void main() {
  vec2 p = (2.0 * gl_FragCoord.xy - u_resolution) / u_resolution.y;
  float wave = 0.5 + 0.5 * sin(9.0 * length(p) * u_scale - 2.0 * u_time);
  vec3 color = mix(vec3(0.008, 0.018, 0.02), vec3(0.04, 1.2, 0.52), wave);
  fragColor = vec4(color, 1.0);
}
`;

const header = `#version 300 es
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform vec2 u_mouse;
uniform float u_scale;
uniform float u_speed;
out vec4 fragColor;
`;

export const pbr_sphere = header + `
const float PI = 3.14159265;

float ggx(float nh, float roughness) {
  float a2 = pow(roughness, 4.0);
  float d = nh * nh * (a2 - 1.0) + 1.0;
  return a2 / max(PI * d * d, 0.0001);
}

vec3 lightPBR(vec3 n, vec3 v, vec3 l, vec3 albedo, float r, vec3 light) {
  vec3 h = normalize(v + l);
  float nl = max(dot(n, l), 0.0);
  float nv = max(dot(n, v), 0.001);
  float nh = max(dot(n, h), 0.0);
  float k = (r + 1.0) * (r + 1.0) / 8.0;
  float vis = nl / (nl * (1.0 - k) + k) * nv / (nv * (1.0 - k) + k);
  vec3 f0 = mix(vec3(0.04), albedo, 0.65);
  vec3 f = f0 + (1.0 - f0) * pow(1.0 - max(dot(v, h), 0.0), 5.0);
  return (0.35 * (1.0 - f) * albedo / PI + ggx(nh, r) * vis * f /
    max(4.0 * nl * nv, 0.001)) * nl * light;
}

void main() {
  vec2 p = (2.0 * gl_FragCoord.xy - u_resolution) / u_resolution.y;
  vec3 ro = vec3(0.0, 0.0, 3.8);
  vec3 rd = normalize(vec3(p, -1.9));
  float radius = clamp(u_scale, 0.35, 1.55);
  float b = dot(rd, ro);
  float d = b * b - dot(ro, ro) + radius * radius;
  vec3 color = mix(vec3(0.004, 0.012, 0.014), vec3(0.024, 0.063, 0.052),
    exp(-1.7 * dot(p, p)));
  float sweep = u_time * u_speed * 0.45;
  float halo = exp(-7.0 * abs(length(p) - 0.58 * radius));
  color += halo * vec3(0.008, 0.055, 0.027);
  if (d > 0.0) {
    vec3 n = normalize(ro + rd * (-b - sqrt(d)));
    vec3 v = -rd;
    float latitude = asin(n.y) * 28.0 + 0.6 * sin(n.x * 13.0 + sweep);
    float bands = 0.5 + 0.5 * sin(latitude);
    vec3 albedo = mix(vec3(0.017, 0.19, 0.09), vec3(0.08, 0.58, 0.27), bands);
    vec3 key = normalize(vec3(-0.55 + 0.5 * sin(sweep), 0.75, 0.8));
    vec3 rim = normalize(vec3(0.9, 0.0, -0.43));
    color = albedo * 0.17;
    color += lightPBR(n, v, key, albedo, 0.24 + 0.18 * bands, vec3(4.4, 5.1, 4.6));
    color += lightPBR(n, v, rim, albedo, 0.33, vec3(6.0, 2.8, 0.59));
    color += pow(1.0 - max(dot(n, v), 0.0), 4.0) * vec3(0.07, 0.36, 0.19);
  }
  fragColor = vec4(color, 1.0);
}
`;

export const sdf_lattice = header + `
mat2 rotate(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, -s, s, c);
}

float scene(vec3 p) {
  float scale = max(u_scale, 0.25);
  p = mod(p * scale + 0.5, 1.0) - 0.5;
  vec3 q = abs(p);
  float beam = min(length(q.xy), min(length(q.yz), length(q.xz))) - 0.043;
  return min(beam, length(p) - 0.096) / scale;
}

void main() {
  vec2 p = (2.0 * gl_FragCoord.xy - u_resolution) / u_resolution.y;
  vec3 ro = vec3(0.25, 0.28, -u_time * u_speed * 0.55);
  vec3 rd = normalize(vec3(p, 1.6));
  rd.xy = rotate(0.16 * sin(u_time * u_speed * 0.27)) * rd.xy;
  rd.xz = rotate(0.16 + 0.17 * (u_mouse.x - 0.5)) * rd.xz;
  float t = 0.0;
  float glow = 0.0;
  vec3 color = vec3(0.008, 0.018, 0.021);
  for (int i = 0; i < 72; ++i) {
    vec3 pos = ro + t * rd;
    float d = scene(pos);
    glow += 0.006 * exp(-abs(d) * 18.0) * exp(-0.22 * t);
    if (d < 0.001) {
      vec2 e = vec2(0.0015, 0.0);
      vec3 n = normalize(vec3(scene(pos + e.xyy) - scene(pos - e.xyy),
        scene(pos + e.yxy) - scene(pos - e.yxy),
        scene(pos + e.yyx) - scene(pos - e.yyx)));
      float diffuse = max(dot(n, normalize(vec3(-0.4, 0.7, 0.4))), 0.0);
      float cells = 0.5 + 0.5 * sin(floor(pos.z * u_scale + 0.5) * 1.7);
      vec3 material = mix(vec3(0.025, 0.42, 0.26), vec3(1.5, 0.48, 0.055), cells);
      color += material * (0.22 + 1.15 * diffuse) * exp(-0.31 * t);
      break;
    }
    t += d;
    if (t > 14.0) break;
  }
  color += glow * vec3(0.25, 0.84, 0.51);
  fragColor = vec4(color, 1.0);
}
`;

export const flow_field = header + `
void main() {
  vec2 p = (2.0 * gl_FragCoord.xy - u_resolution) / u_resolution.y;
  vec2 q = p * max(u_scale, 0.25);
  float time = u_time * u_speed * 0.38;
  for (int i = 1; i <= 5; ++i) {
    float f = float(i);
    q += vec2(sin(q.y * f + time + f), cos(q.x * f - 0.7 * time)) * (0.38 / f);
  }
  float phase = 13.0 * q.x + 5.0 * q.y + 2.2 * sin(q.y * 4.0);
  float stripe = 0.5 + 0.5 * cos(phase);
  float ink = smoothstep(0.18, 0.8, stripe);
  float ridge = pow(stripe, 21.0);
  float ember = pow(0.5 + 0.5 * sin(q.y * 4.0 + time + q.x), 6.0);
  vec3 color = mix(vec3(0.008, 0.017, 0.023), vec3(0.03, 0.35, 0.23), ink);
  color += ridge * mix(vec3(0.05, 1.25, 0.59), vec3(2.6, 0.89, 0.09), ember);
  color *= 0.33 + 0.67 * exp(-0.39 * dot(p, p));
  fragColor = vec4(color, 1.0);
}
`;

export const presets = Object.freeze({ pbr_sphere, sdf_lattice, flow_field });

export const bloom_extract = `#version 300 es
precision highp float;
uniform sampler2D u_scene;
uniform vec2 u_outputSize;
uniform float u_threshold;
out vec4 fragColor;

void main() {
  vec2 uv = gl_FragCoord.xy / u_outputSize;
  vec2 pixel = 0.5 / vec2(textureSize(u_scene, 0));
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int y = -1; y <= 1; y += 2) {
    for (int x = -1; x <= 1; x += 2) {
      vec3 color = texture(u_scene, uv + vec2(float(x), float(y)) * pixel).rgb;
      float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
      float weight = 1.0 / (1.0 + max(luma, 0.0));
      float excess = clamp((luma - u_threshold) / max(luma, 0.0001), 0.0, 1.0);
      sum += color * excess * weight;
      total += weight;
    }
  }
  fragColor = vec4(sum / max(total, 0.0001), 1.0);
}
`;

export const bloom_blur = `#version 300 es
precision highp float;
uniform sampler2D u_image;
uniform vec2 u_direction;
out vec4 fragColor;

void main() {
  vec2 size = vec2(textureSize(u_image, 0));
  vec2 uv = gl_FragCoord.xy / size;
  vec2 stepUV = u_direction / size;
  vec3 color = texture(u_image, uv).rgb * 0.227027;
  color += (texture(u_image, uv + stepUV * 1.384615).rgb +
    texture(u_image, uv - stepUV * 1.384615).rgb) * 0.316216;
  color += (texture(u_image, uv + stepUV * 3.230769).rgb +
    texture(u_image, uv - stepUV * 3.230769).rgb) * 0.070270;
  fragColor = vec4(color, 1.0);
}
`;

export const tonemap_aces = `#version 300 es
precision highp float;
uniform sampler2D u_scene;
uniform sampler2D u_bloom;
uniform vec2 u_outputSize;
uniform float u_strength;
uniform float u_exposure;
uniform bool u_useACES;
out vec4 fragColor;

vec3 aces(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec2 uv = gl_FragCoord.xy / u_outputSize;
  vec3 color = texture(u_scene, uv).rgb;
  if (u_strength > 0.0) color += texture(u_bloom, uv).rgb * u_strength;
  color = max(color * u_exposure, vec3(0.0));
  color = u_useACES ? aces(color) : min(color, vec3(1.0));
  vec3 srgb = mix(12.92 * color, 1.055 * pow(color, vec3(1.0 / 2.4)) - 0.055,
    step(vec3(0.0031308), color));
  fragColor = vec4(srgb, 1.0);
}
`;

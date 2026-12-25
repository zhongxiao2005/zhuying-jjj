export function mesh(gl, vertex, fragment) {
  const program = gl.createProgram()
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, '#version 300 es\nprecision highp float;\n' + source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader))
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program))
  const vao = gl.createVertexArray(), buffer = gl.createBuffer()
  let count = 0
  return {
    uniform: name => gl.getUniformLocation(program, name),
    upload(vertices, size) {
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, size, gl.FLOAT, false, 0, 0)
      gl.bindVertexArray(null)
      count = vertices.length / size
    },
    draw(setUniforms, start = 0, end = count, instances = 1) {
      gl.disable(gl.CULL_FACE)
      gl.useProgram(program)
      gl.bindVertexArray(vao)
      setUniforms()
      if (instances > 1) gl.drawArraysInstanced(gl.TRIANGLES, start, end-start, instances)
      else gl.drawArrays(gl.TRIANGLES, start, end-start)
      gl.bindVertexArray(null)
    },
    dispose() {
      gl.deleteVertexArray(vao)
      gl.deleteBuffer(buffer)
      gl.deleteProgram(program)
    },
  }
}

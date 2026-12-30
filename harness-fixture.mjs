import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function installHarnesses(dir) {
  const scripts = {
    claude: `
      if (args[0] === 'auth') send({ loggedIn: false })
      else if (args.includes('--input-format')) {
        const request = JSON.parse(fs.readFileSync(0,'utf8'))
        send({ type:'control_response', response:{ request_id:request.request_id, response:{
          models:[{value:'opus',displayName:'Opus',supportedEffortLevels:['low','high']}]
        }}})
      } else throw Error('Signed-out CLI should not run')
    `,
    codex: `
      if (args[0] === 'app-server') {
        require('node:readline').createInterface({input:process.stdin}).on('line', line => {
          const {id,method} = JSON.parse(line)
          if (method === 'initialize') send({id,result:{}})
          if (method === 'model/list') send({id,result:{data:[
            {model:'codex-test',displayName:'Codex Test',isDefault:true,
             supportedReasoningEfforts:[{reasoningEffort:'high'}]}
          ]}})
        })
      } else {
        assert.equal(model,'codex-test')
        assert.ok(args.includes('model_reasoning_effort="high"'))
        if (process.env.NSTACK_REX === '1') assert.match(fs.readFileSync(0,'utf8'), /Private layout instructions/)
        if (process.env.NSTACK_READ_ONLY !== '1') fs.writeFileSync('partial','unfinished')
        send({type:'turn.failed',error:{message:'subscription expired'}})
        process.exitCode = 1
      }
    `,
    opencode: `
      if (args[0] === 'api') send({data:[
        {enabled:true,providerID:'test',type:'chat',id:'chat',name:'Test Chat',variants:[{id:'low'}]},
        {enabled:false,providerID:'test',type:'chat',id:'hidden',name:'Hidden'},
        {enabled:true,providerID:'test',type:'image',id:'image',name:'Image'}
      ]})
      else {
        assert.equal(model,'test/chat#low')
        if (process.env.NSTACK_REX === '1') assert.match(args.at(-1), /Private layout instructions/)
        assert.ok(args.includes('--standalone'))
        assert.equal(fs.existsSync('partial'),false)
        const text = process.env.NSTACK_READ_ONLY === '1'
          ? JSON.stringify({passed:false,output:'Review rejected'}) : 'Backup succeeded'
        send({type:'step_finish',part:{tokens:{input:1200,output:300,reasoning:50,cache:{read:400,write:0}},cost:0.0123}})
        send({type:'text',part:{text}})
      }
    `,
    agy: `
      if (args[0] === 'models') console.log('gemini-high\\tGemini (High)\\ngemini-low\\tGemini (Low)')
      else {
        assert.equal(model,'gemini-high')
        send({type:'result',subtype:'success',result:'Final backup'})
      }
    `,
  }
  for (const [name, script] of Object.entries(scripts)) {
    writeFileSync(
      join(dir, name),
      `#!${process.execPath}
      const fs = require('node:fs')
      const assert = require('node:assert/strict')
      const args = process.argv.slice(2)
      const model = args[args.indexOf('--model')+1]
      const send = value => console.log(JSON.stringify(value))
      ${script}`,
      { mode: 0o700 },
    )
  }
  process.env.PATH = `${dir}:${process.env.PATH}`
  process.env.NSTACK_HARNESSES = Object.keys(scripts).join(',')
}

import { mkdirSync,mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { assertSetupMileageHandoffCompatible,createDatabase } from '../src/steps/database.js';
import { wrangler,WranglerError } from '../src/lib/wrangler.js';

const Database=createRequire(new URL('../../update-engine/package.json',import.meta.url))('better-sqlite3') as typeof import('../../update-engine/node_modules/better-sqlite3');
vi.mock('@clack/prompts',()=>({spinner:()=>({start:vi.fn(),stop:vi.fn()}),log:{warn:vi.fn()}}));
vi.mock('../src/lib/wrangler.js',async original=>({...await original<typeof import('../src/lib/wrangler.js')>(),wrangler:vi.fn()}));
vi.mock('@line-harness/update-engine',async()=>import('../../update-engine/src/migrations.js'));
const id='00000000-0000-4000-8000-000000000001';
const closes:Array<()=>void>=[];
beforeEach(()=>{vi.clearAllMocks();});
afterEach(()=>{closes.splice(0).forEach(close=>close());});

describe('setup SQL arguments keep handoff and resumed schema safe',()=>{
  function handoff() {
    const sqlite=new Database(':memory:');closes.push(()=>sqlite.close());const queries:string[]=[];
    vi.mocked(wrangler).mockImplementation(async args=>{
      expect(args.slice(0,4)).toEqual(['d1','execute','offline','--remote']);
      const sql=args[args.indexOf('--command')+1];queries.push(sql);
      // A real Windows runner checks the actual npx.cmd boundary separately.
      // Here an unsafe argument is refused before executing any SQL.
      expect(sql).not.toMatch(/[\r\n]/);
      return JSON.stringify([{success:true,results:sqlite.prepare(sql).all()}]);
    });
    return {sqlite,queries,run:()=>assertSetupMileageHandoffCompatible({databaseName:'offline',databaseId:id})};
  }
  it('can inspect a fresh database with a single-line SELECT',async()=>{
    const s=handoff();await s.run();expect(s.queries).toHaveLength(1);
  });
  it('checks joined receipts and still blocks unresolved history',async()=>{
    const s=handoff();s.sqlite.exec(`CREATE TABLE _line_harness_legacy_mileage_claims(engagement_event_id TEXT);
      CREATE TABLE mileage_event_queue(engagement_event_id TEXT,status TEXT);
      INSERT INTO _line_harness_legacy_mileage_claims VALUES('synthetic');`);
    await expect(s.run()).rejects.toThrow('Historical mileage is still awaiting');
    expect(s.queries).toHaveLength(2);
    expect(s.sqlite.prepare('SELECT * FROM _line_harness_legacy_mileage_claims').all()).toEqual([{engagement_event_id:'synthetic'}]);
    s.sqlite.exec("INSERT INTO mileage_event_queue VALUES('synthetic','processed')");
    await s.run();expect(s.queries).toHaveLength(4);
  });
  it('still blocks held history when the queue table is absent',async()=>{
    const s=handoff();s.sqlite.exec("CREATE TABLE _line_harness_legacy_mileage_claims(engagement_event_id TEXT); INSERT INTO _line_harness_legacy_mileage_claims VALUES('synthetic')");
    await expect(s.run()).rejects.toThrow('Historical mileage is still awaiting');
  });
  it('resumes commented additive statements without replaying destructive SQL or overwriting existing data',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'clh-sql-args-'));closes.push(()=>rmSync(dir,{recursive:true,force:true}));
    const sqlDir=join(dir,'packages/db');mkdirSync(join(sqlDir,'migrations'),{recursive:true});
    writeFileSync(join(sqlDir,'schema.sql'),`-- Existing base\nCREATE TABLE IF NOT EXISTS line_accounts(id TEXT PRIMARY KEY);\n`);
    writeFileSync(join(sqlDir,'migrations/001_synthetic.sql'),`-- Round 2 Migration: synthetic only\nALTER TABLE line_accounts ADD COLUMN extra TEXT;\n-- Preserve the existing row\nUPDATE line_accounts SET extra='new';\nDROP TABLE line_accounts;\n`);
    const sqlite=new Database(':memory:');closes.push(()=>sqlite.close());sqlite.exec("CREATE TABLE line_accounts(id TEXT PRIMARY KEY,kept TEXT); INSERT INTO line_accounts VALUES('synthetic','keep-this')");
    const queries:string[]=[];
    vi.mocked(wrangler).mockImplementation(async args=>{
      if(args[1]==='create')throw new WranglerError('already exists','already exists');
      if(args[1]==='list')return JSON.stringify([{name:'offline',uuid:id}]);
      if(args.includes('--file'))throw new WranglerError('already exists','already exists');
      const sql=args[args.indexOf('--command')+1];queries.push(sql);
      if(sql.trimStart().startsWith('--'))throw new WranglerError('Unknown argument','Unknown argument');
      if(/^SELECT/i.test(sql))return JSON.stringify([{success:true,results:sqlite.prepare(sql).all()}]);
      try{sqlite.exec(sql);}catch(error){throw new WranglerError(String(error),String(error));}
      return JSON.stringify([{success:true,results:[]}]);
    });
    await createDatabase(dir,'offline',{legacyMileageProjectionVersion:1});
    expect(sqlite.prepare('SELECT * FROM line_accounts').all()).toEqual([{id:'synthetic',kept:'keep-this',extra:'new'}]);
    expect(queries.some(sql=>/^DROP/i.test(sql))).toBe(false);
    sqlite.exec("UPDATE line_accounts SET extra='changed-after-first-run'");
    await createDatabase(dir,'offline',{legacyMileageProjectionVersion:1});
    expect(sqlite.prepare('SELECT * FROM line_accounts').all()).toEqual([{id:'synthetic',kept:'keep-this',extra:'changed-after-first-run'}]);
  });
});

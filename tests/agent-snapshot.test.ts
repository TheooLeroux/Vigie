import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, copyFileSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("Le point de retour se construit hors site et remet le service en ligne avant compression",
  {skip:process.platform==="win32"},()=>{
  for (const file of ["refresh-agent","backup-agent-trial","agent-snapshot"])
    execFileSync("php",["-l","scripts/"+file+".php"]);
  const dir=mkdtempSync(join(tmpdir(),"snapshot-"));
  try {
    mkdirSync(join(dir,"backups"));
    mkdirSync(join(dir,"site"));
    writeFileSync(join(dir,"site","sample"),"ok");
    copyFileSync("scripts/agent-snapshot.php",join(dir,"agent.php"));
    writeFileSync(join(dir,"exercise.php"),`<?php
require 'agent.php';
$offline=false;
function va_tree($path){return 1;}
function va_uuid($id){return true;}
function va_save($file,$value){file_put_contents($file,json_encode($value));}
function va_envelope($v,$key){return $v;}
function va_verify_backup($config,$id){return json_decode(file_get_contents('backups/'.$id.'/manifest.json'),true);}
function va_wp($config,$args){
    global $offline;
    if ($args[0]==='maintenance-mode') $offline=$args[1]==='activate';
    if ($args[1]==='export') {
        if (getenv('FAIL_TEST')) throw new Exception();
        file_put_contents($args[2],'sample');
    }
}
function va_run($args){
    global $offline;
    if ($args[0]==='/bin/tar' && $offline) throw new Exception();
    $proc=proc_open($args,[['file','/dev/null','r'],['file','/dev/null','w'],['file','/dev/null','w']],$pipes);
    if (proc_close($proc)!==0) throw new Exception();
}
$config=['root'=>__DIR__.'/site','secret'=>'dummy'];
foreach (['probe','normal','failure'] as $run) {
    if ($run==='failure') putenv('FAIL_TEST=1');
    try {
        $result=va_backup($config,$run,$run==='probe');
        if (!$result['manifest']['files'] || $run==='failure') exit(2);
    } catch (Throwable $e) { if ($run!=='failure' || $e->getMessage()!=='backup_database_export') exit(3); }
    if ($offline || file_exists('backups/'.$run.'/snapshot')) exit(4);
}
`);
    execFileSync("php",["exercise.php"],{cwd:dir});
    assert.equal(readFileSync(join(dir,"site","sample"),"utf8"),"ok");
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

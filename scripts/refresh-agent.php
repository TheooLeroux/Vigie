<?php
// Restricted to one previously inventoried version. Never edit WordPress files.
declare(strict_types=1);
umask(0077);
$stage='agent';
$old='fe27b008b3e4fea7ce147bfc98f3f2894d7b926647daae6f450dc69920694b6e';
$new='cad89b9b164371aad36615531a95fd6db0ca9eaf55ed3c7bbf761411ffe40a6a';
$root=getenv('PROBE_ROOT');
$dir=getcwd();
$ok=false;
$begin=time();
$candidate=null;
try {
    if (PHP_SAPI!=='cli' || realpath($root)!==$root || realpath(getenv('AGENT_DIR'))!==getenv('AGENT_DIR') ||
        $dir!==getenv('AGENT_DIR') || str_starts_with($dir.'/', $root.'/') || (fileperms($dir)&0077)!==0 ||
        is_link('agent.php') || is_link('agent.lock') || hash_file('sha256','agent.php')!==$old ||
        hash_file('sha256','bootstrap.php')!=='1e63037c561a666f07381bcc0285c57e4a0f3df3d5bba490760d99dff613e7a6') throw new Exception();
    $stage='lock';
    $lock=fopen('agent.lock','c');
    if (!$lock || !flock($lock,LOCK_EX|LOCK_NB)) throw new Exception();
    $stage='candidate';
    $source=file_get_contents('agent.php');
    $snapshot=trim(substr(base64_decode('SNAPSHOT_SOURCE',true),6))."\n";
    $content=substr($source,0,strpos($source,'function va_backup(')).$snapshot.substr($source,strpos($source,'function va_verify_backup('));
    $header='function va_update(array $config, array $job): array {';
    $content=str_replace($header,$header."\n".'    va_verify_backup($config,$job[\'runId\']);',$content);
    if (hash('sha256',$content)!==$new) throw new Exception();
    $candidate=$dir.'/candidate-'.bin2hex(random_bytes(16)).'.php';
    if (file_put_contents($candidate,$content,LOCK_EX)!==strlen($content) || hash_file('sha256',$candidate)!==$new) throw new Exception();
    require $candidate;
    $config=va_json($dir.'/config.json');
    if ($config['root']!==$root || $config['workerSha256']!==$old || $config['environment']!=='production' ||
        realpath($config['phpBinary'])!==realpath(PHP_BINARY) || file_exists($root.'/.maintenance')) throw new Exception();
    $stage='probe';
    $run=vsprintf('%s%s-%s-4%s-8%s-%s%s%s',array_map(fn($s,$i)=>in_array($i,[3,4])?substr($s,1):$s,
        str_split(bin2hex(random_bytes(16)),4),range(0,7)));
    $trial=va_backup($config,$run,true);
    $stage='verify';
    if (va_verify_backup($config,$run)!==$trial['manifest']) throw new Exception();
    $stage='cleanup';
    $folder=$dir.'/backups/'.$run;
    if (realpath($folder)!==$folder || $trial['backup']!==$folder) throw new Exception();
    foreach (['database.sql','files.tar.gz','manifest.json'] as $name) if (!unlink($folder.'/'.$name)) throw new Exception();
    if (!rmdir($folder)) throw new Exception();
    $stage='activate';
    if (va_json('config.json')!==$config || hash_file('sha256','agent.php')!==$old || hash_file('sha256',$candidate)!==$new ||
        file_exists($root.'/.maintenance')) throw new Exception();
    foreach (glob('jobs/*.json') ?: [] as $job) if (time()-filemtime($job)<900 && !file_exists('results/'.basename($job))) throw new Exception();
    $previous=$dir.'/agent-'.$old.'.bak';
    if (!file_exists($previous) && !link('agent.php',$previous)) throw new Exception();
    if (is_link($previous) || hash_file('sha256',$previous)!==$old) throw new Exception();
    $next=$config;
    $next['workerSha256']=$new;
    if (!rename($candidate,'agent.php')) throw new Exception();
    $candidate=null;
    try {
        va_save('config.json',$next);
        if (va_json('config.json')!==$next || hash_file('sha256','agent.php')!==$new) throw new Exception();
        va_save('backup-readiness.json',va_envelope(['root'=>$root,'time'=>time(),'previous'=>$old,'current'=>$new,
            'config'=>hash_file('sha256','config.json'),'verified'=>true],$config['secret']));
    } catch (Throwable $e) {
        if (rename($previous,'agent.php')) va_save('config.json',$config);
        throw $e;
    }
    $ok=true;
} catch (Throwable $e) {
    if (preg_match('/^backup_(copy|synchronize|database_check|database_export|maintenance|compression|verification|cleanup)$/D',$e->getMessage(),$m)) $stage=$m[1];
} finally {
    if ($candidate!==null && is_file($candidate)) unlink($candidate);
}
echo json_encode(['ok'=>$ok,'stage'=>$stage,'seconds'=>['probe'=>time()-$begin]]);

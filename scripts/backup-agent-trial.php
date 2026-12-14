<?php
// CLI over the existing backup transport. Only the private scratch copy is writable.
declare(strict_types=1);
umask(0077);
$stage='agent';
$root=getenv('PROBE_ROOT');
$dir=getcwd();
$begin=time();
$elapsed=[];
$folder=null;
$ok=false;
try {
    if (PHP_SAPI!=='cli' || realpath($root)!==$root || realpath(getenv('AGENT_DIR'))!==getenv('AGENT_DIR') ||
        $dir!==getenv('AGENT_DIR') || str_starts_with($dir.'/', $root.'/') || (fileperms($dir)&0077)!==0 ||
        is_link('agent.php') || hash_file('sha256','agent.php')!=='fe27b008b3e4fea7ce147bfc98f3f2894d7b926647daae6f450dc69920694b6e') throw new Exception();
    require $dir.'/agent.php';
    $config=va_json($dir.'/config.json');
    if ($config['root']!==$root || $config['workerSha256']!==hash_file('sha256','agent.php') ||
        realpath($config['phpBinary'])!==realpath(PHP_BINARY) || file_exists($root.'/.maintenance') ||
        realpath($dir.'/backups')!==$dir.'/backups') throw new Exception();
    $stage='lock';
    $lock=fopen('agent.lock','c');
    if (!$lock || !flock($lock,LOCK_EX|LOCK_NB)) throw new Exception();
    $stage='space';
    $bytes=va_tree($root);
    if (disk_free_space($dir)<$bytes*3+104857600) throw new Exception();
    $run='probe-'.bin2hex(random_bytes(16));
    $temp=$dir.'/backups/'.$run;
    if (!mkdir($temp,0700)) throw new Exception();
    $folder=$temp;
    $stage='copy';
    $source=$folder.'/snapshot';
    if (!mkdir($source,0700)) throw new Exception();
    $sync=['/usr/bin/rsync','-a','--exclude=/.maintenance',$root.'/',$source.'/'];
    va_run($sync,720,false);
    $elapsed['copy']=time()-$begin;
    $stage='synchronize';
    $tick=time();
    va_run($sync,120,false);
    va_tree($source);
    $elapsed['synchronize']=time()-$tick;
    $stage='database';
    $tick=time();
    va_wp($config,['db','check']);
    va_wp($config,['db','export',$folder.'/database.sql','--single-transaction','--quick','--add-drop-table'],300);
    if (!is_file($folder.'/database.sql') || !filesize($folder.'/database.sql')) throw new Exception();
    $elapsed['database']=time()-$tick;
    $stage='compress';
    $tick=time();
    va_run(['/bin/tar','-I','gzip -1','-cf',$folder.'/files.tar.gz','-C',$source,'.'],900,false);
    $elapsed['compress']=time()-$tick;
    $stage='verify';
    $tick=time();
    va_run(['/bin/tar','-tzf',$folder.'/files.tar.gz'],480,false);
    $manifest=['root'=>$root,'runId'=>$run,'createdAt'=>time(),'files'=>hash_file('sha256',$folder.'/files.tar.gz'),'database'=>hash_file('sha256',$folder.'/database.sql')];
    va_save($folder.'/manifest.json', va_envelope($manifest,$config['secret']));
    if (va_verify_backup($config,$run)!==$manifest) throw new Exception();
    $elapsed['verify']=time()-$tick;
    $ok=true;
} catch (Throwable $e) {
    $ok=false;
} finally {
    if ($folder!==null) {
        try {
            if (realpath($folder)!==$folder || $folder!==$dir.'/backups/'.$run) throw new Exception();
            $walk=new RecursiveIteratorIterator(new RecursiveDirectoryIterator($folder, FilesystemIterator::SKIP_DOTS), RecursiveIteratorIterator::CHILD_FIRST);
            foreach ($walk as $entry) {
                if (!($entry->isLink() || !$entry->isDir() ? unlink($entry->getPathname()) : rmdir($entry->getPathname()))) throw new Exception();
            }
            if (!rmdir($folder)) throw new Exception();
        } catch (Throwable $e) { $ok=false; $stage='cleanup'; }
    }
}
echo json_encode(['ok'=>$ok,'stage'=>$stage,'seconds'=>$elapsed ?: new stdClass()]);

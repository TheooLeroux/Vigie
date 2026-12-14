<?php
// This function runs inside the existing private, signed Vigie agent.
// Only the disposable qualification uses $probe. Live jobs cannot request it.
function va_backup(array $config, string $run, bool $probe=false): array {
    $root=$config['root'];
    $folder=__DIR__.'/backups/'.$run;
    if (!va_uuid($run) || realpath(__DIR__.'/backups')!==__DIR__.'/backups' ||
        file_exists($folder) || is_link($folder) || file_exists($root.'/.maintenance'))
        throw new RuntimeException('backup_or_maintenance_exists');
    $bytes=va_tree($root);
    if (disk_free_space(__DIR__)<$bytes*3+104857600) throw new RuntimeException('disk_space');
    if (!mkdir($folder,0700)) throw new RuntimeException('backup_creation');
    $snapshot=$folder.'/snapshot';
    $stage='copy';
    try {
        if (!mkdir($snapshot,0700)) throw new RuntimeException();
        $sync=['/usr/bin/rsync','-a','--exclude=/.maintenance',$root.'/',$snapshot.'/'];
        va_run($sync,720,false);
        $stage='database_check';
        va_wp($config,['db','check']);
        if (file_exists($root.'/.maintenance')) throw new RuntimeException('maintenance_exists');
        $stage='maintenance';
        if (!$probe) va_wp($config,['maintenance-mode','activate']);
        try {
            $stage='synchronize';
            if (realpath($snapshot)!==$snapshot || !str_starts_with($snapshot,__DIR__.'/backups/')) throw new RuntimeException();
            va_run(['/usr/bin/rsync','-a','--delete','--exclude=/.maintenance',$root.'/',$snapshot.'/'],120,false);
            $stage='database_export';
            va_wp($config,['db','export',$folder.'/database.sql','--single-transaction','--quick','--add-drop-table'],300);
            if (!is_file($folder.'/database.sql') || !filesize($folder.'/database.sql')) throw new RuntimeException();
        } finally {
            if (!$probe) va_wp($config,['maintenance-mode','deactivate']);
        }
        $stage='compression';
        va_tree($snapshot);
        va_run(['/bin/tar','-I','gzip -1','-cf',$folder.'/files.tar.gz','-C',$snapshot,'.'],900,false);
        $stage='verification';
        va_run(['/bin/tar','-tzf',$folder.'/files.tar.gz'],480,false);
        $manifest=['root'=>$root,'runId'=>$run,'createdAt'=>time(),'files'=>hash_file('sha256',$folder.'/files.tar.gz'),'database'=>hash_file('sha256',$folder.'/database.sql')];
        va_save($folder.'/manifest.json',va_envelope($manifest,$config['secret']));
        if (va_verify_backup($config,$run)!==$manifest) throw new RuntimeException();
        return ['backup'=>$folder,'manifest'=>$manifest];
    } catch (Throwable $e) {
        throw new RuntimeException('backup_'.$stage);
    } finally {
        if (realpath($snapshot)===$snapshot) {
            $walk=new RecursiveIteratorIterator(new RecursiveDirectoryIterator($snapshot, FilesystemIterator::SKIP_DOTS), RecursiveIteratorIterator::CHILD_FIRST);
            foreach ($walk as $entry) {
                if (!($entry->isLink() || !$entry->isDir() ? unlink($entry->getPathname()) : rmdir($entry->getPathname()))) throw new RuntimeException('backup_cleanup');
            }
            if (!rmdir($snapshot)) throw new RuntimeException('backup_cleanup');
        }
    }
}

function compareReferenceBatches(baseline, csvPath)
    % Time complete batch handlers on the same path and compare their replies.
    % Copyright 2026 The MathWorks, Inc.
    folder = tempname;
    mkdir(folder);
    savedPath = path;
    savedDir = pwd;
    cleanup = onCleanup(@() restore(folder, savedDir, savedPath)); %#ok<NASGU>
    addpath(fullfile(savedDir, 'matlab'));
    source = fullfile(baseline, 'matlab', '+matlabls', '+handlers', '+navigation', 'resolveNamesToPaths.m');
    cd(folder);
    write('originalBatch.m', strrep(fileread(source), 'resolveNamesToPaths(', 'originalBatch('));
    for k = 1:8
        write(sprintf('batchTarget%d.m', k), sprintf('function batchTarget%d\nend\n', k));
    end
    rehash;

    output = fopen(csvPath, 'w');
    closeFile = onCleanup(@() fclose(output)); %#ok<NASGU>
    fprintf(output, 'requests,names,round,base_first,base_ms,new_ms\n');
    for n = [1 4 32 128 512]
        for count = unique([1 min(n, 8)])
            items = repmat(struct('name', '', 'contextFile', ''), 1, n);
            for i = 1:n
                items(i).name = sprintf('batchTarget%d', mod(i-1, count)+1);
                items(i).contextFile = fullfile(folder, sprintf('caller%d.m', i));
            end
            payload = jsonencode(items);
            for k = -3:24
                if mod(k, 2)
                    [expected, baseTime] = measure(@originalBatch, payload);
                    [actual, newTime] = measure(@matlabls.handlers.navigation.resolveNamesToPaths, payload);
                else
                    [actual, newTime] = measure(@matlabls.handlers.navigation.resolveNamesToPaths, payload);
                    [expected, baseTime] = measure(@originalBatch, payload);
                end
                assert(strcmp(actual, expected) && strcmp(pwd, folder));
                fprintf(output, '%d,%d,%d,%d,%.6f,%.6f\n', n, count, k, mod(k, 2), baseTime, newTime);
            end
        end
    end
end

function [value, ms] = measure(lookup, payload)
    timer = tic;
    value = lookup(payload);
    ms = 1000 * toc(timer);
end

function write(file, contents)
    fid = fopen(file, 'w');
    fprintf(fid, '%s', contents);
    fclose(fid);
end

function restore(folder, savedDir, savedPath)
    cd(savedDir);
    path(savedPath);
    rmdir(folder, 's');
end

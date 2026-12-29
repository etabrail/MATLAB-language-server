function compareFirstLookups(baseline, csvPath)
    % Compare both resolvers against the same files and MATLAB search path.
    % Copyright 2026 The MathWorks, Inc.
    folder = tempname;
    mkdir(folder);
    savedPath = path;
    savedDir = pwd;
    cleanup = onCleanup(@() restore(folder, savedDir, savedPath)); %#ok<NASGU>
    addpath(fullfile(savedDir, 'matlab'));
    source = fullfile(baseline, 'matlab', '+matlabls', '+handlers', '+navigation', 'resolveNameToPath.m');
    write(fullfile(folder, 'originalLookup.m'), strrep(fileread(source), 'resolveNameToPath(', 'originalLookup('));
    addpath(folder);
    current = fullfile(folder, 'current folder');
    other = fullfile(folder, 'on path');
    fallback = fullfile(folder, 'fallback');
    mkdir(current);
    mkdir(other);
    mkdir(fallback);
    mkdir(fullfile(current, '+example'));
    mkdir(fullfile(current, '@Legacy'));
    mkdir(fullfile(fallback, '+pkg'));
    names = {'scaleValue','shadowed','onlyOnPath','onlyInContext','example.step','Legacy','LocalClass', ...
        'localScript','candidate','contextFile','name','parula','disp','noSuchStudyFunction'};
    for name = {'scaleValue','shadowed','candidate','contextFile','name'}
        createFunction(current, name{1});
    end
    createFunction(other, 'shadowed');
    createFunction(other, 'onlyOnPath');
    createFunction(fallback, 'shadowed');
    createFunction(fallback, 'onlyInContext');
    createFunction(fullfile(current,'+example'), 'step');
    createFunction(fullfile(current,'@Legacy'), 'Legacy');
    write(fullfile(current,'LocalClass.m'), sprintf('classdef LocalClass\nend\n'));
    write(fullfile(current,'localScript.m'), 'x = 1;');
    addpath(other);
    cd(current);
    rehash;
    count = 0;
    for context = {'', fullfile(current,'trial.m'), fullfile(fallback,'+pkg','trial.m')}
        for name = names
            expected = originalLookup(name{1}, context{1});
            actual = matlabls.handlers.navigation.resolveNameToPath(name{1}, context{1});
            assert(strcmp(actual, expected), 'Mismatch for %s: %s vs %s', name{1}, actual, expected);
            assert(strcmp(pwd, current));
            count = count + 1;
        end
    end
    fprintf('Matched %d lookups and verified the current folder.\n', count);
    if nargin == 2
        timeLookups(csvPath, current, other, fallback);
    end
end

function timeLookups(csvPath, current, other, fallback)
    categories = {'current','other','context','missing'};
    for k = 1:52
        createFunction(current, sprintf('current%d', k));
        createFunction(other, sprintf('other%d', k));
        createFunction(fallback, sprintf('context%d', k));
    end
    rehash;
    output = fopen(csvPath, 'w');
    cleanup = onCleanup(@() fclose(output)); %#ok<NASGU>
    fprintf(output, 'category,sample,base_first,base_ms,new_ms\n');
    context = fullfile(fallback, '+pkg', 'trial.m');
    for k = 1:52
        for category = categories
            name = sprintf('%s%d', category{1}, k);
            if mod(k, 2)
                [expected, baseTime] = measure(@originalLookup, name, context);
                [actual, newTime] = measure(@matlabls.handlers.navigation.resolveNameToPath, name, context);
            else
                [actual, newTime] = measure(@matlabls.handlers.navigation.resolveNameToPath, name, context);
                [expected, baseTime] = measure(@originalLookup, name, context);
            end
            assert(strcmp(actual, expected), 'Mismatch for %s', name);
            assert(strcmp(pwd, current));
            fprintf(output, '%s,%d,%d,%.6f,%.6f\n', category{1}, k, mod(k, 2), baseTime, newTime);
        end
    end
end

function [value, ms] = measure(lookup, name, context)
    timer = tic;
    value = lookup(name, context);
    ms = 1000 * toc(timer);
end

function createFunction(folder, name)
    write(fullfile(folder, [name '.m']), sprintf('function y = %s(x)\ny = 2*x;\nend\n', name));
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

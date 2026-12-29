function resultJson = resolveNamesToPaths(requestsJson, replyId)
    % RESOLVENAMESTOPATHS Batch-resolves an array of {name, contextFile} requests
    % via matlabls.handlers.navigation.resolveNameToPath while deduplicating
    % current-path lookups and grouping package-root fallback cd operations per
    % unique directory.

    % Copyright 2026 The MathWorks, Inc.

    raw = strtrim(char(string(requestsJson)));
    if isempty(raw) || strcmp(raw, '[]')
        resultJson = '{"paths":[],"errors":[]}';
        return;
    end

    items = jsondecode(raw);
    if isempty(items)
        resultJson = '{"paths":[],"errors":[]}';
        return;
    end

    n = numel(items);
    % Resolve once per name before retrying misses in the callers' package roots.
    names = cell(1, n);
    for idx = 1:n
        item = getItem(items, idx);
        names{idx} = char(string(item.name));
    end
    [paths, errors] = resolveOnPath(names);
    retry = find(cellfun('isempty', paths) & cellfun('isempty', errors));
    if ~isempty(retry)
        pendingByDir = containers.Map('KeyType', 'char', 'ValueType', 'any');
        for idx = retry
            item = getItem(items, idx);
            targetDir = computePackageRootDir(item.contextFile);
            if ~isempty(targetDir) && isfolder(targetDir)
                if isKey(pendingByDir, targetDir)
                    list = pendingByDir(targetDir);
                    list(end + 1) = idx; %#ok<AGROW>
                    pendingByDir(targetDir) = list;
                else
                    pendingByDir(targetDir) = idx;
                end
            end
        end
    end

    % Visit each package root once and restore the directory before replying.
    if ~isempty(retry) && ~isempty(pendingByDir)
        origDir = pwd;
        restoreCleanup = onCleanup(@() cd(origDir));
        dirKeys = keys(pendingByDir);
        for dIdx = 1:numel(dirKeys)
            targetDir = dirKeys{dIdx};
            indices = pendingByDir(targetDir);
            try
                cd(targetDir);
            catch ME
                for j = 1:numel(indices)
                    errors{indices(j)} = ME.message;
                end
                continue;
            end
            [paths(indices), errors(indices)] = resolveOnPath(names(indices));
        end
        clear restoreCleanup;
    end

    resultJson = jsonencode(struct('paths', {paths}, 'errors', {errors}));
    if nargin == 2
        matlabls.utils.sendLocalReply(replyId, resultJson);
    end
end

function [paths, errors] = resolveOnPath(names)
    [distinct, ~, positions] = unique(names, 'stable');
    paths = repmat({''}, 1, numel(distinct));
    errors = paths;
    for k = 1:numel(distinct)
        try
            paths{k} = char(string(matlabls.handlers.navigation.resolveNameToPath(distinct{k}, '')));
        catch ME
            errors{k} = ME.message;
        end
    end
    positions = positions(:).';
    paths = paths(positions);
    errors = errors(positions);
end

function item = getItem(items, idx)
    if iscell(items)
        item = items{idx};
    else
        item = items(idx);
    end
end

function targetDir = computePackageRootDir(filePath)
    parentDir = fileparts(char(string(filePath)));
    if isempty(parentDir)
        targetDir = '';
        return;
    end
    splitDirs = strsplit(parentDir, filesep, 'CollapseDelimiters', false);

    lastInd = numel(splitDirs);
    if lastInd > 1 && strcmp(splitDirs{lastInd}, 'private')
        lastInd = lastInd - 1;
    end
    if lastInd > 1 && startsWith(splitDirs{lastInd}, '@')
        lastInd = lastInd - 1;
    end
    while lastInd > 1
        if ~startsWith(splitDirs{lastInd}, '+')
            break;
        end
        lastInd = lastInd - 1;
    end

    targetDir = strjoin(splitDirs(1:lastInd), filesep);
    if ispc && endsWith(targetDir, ':')
        targetDir = [targetDir filesep];
    elseif ~ispc && isempty(targetDir) && startsWith(parentDir, filesep)
        targetDir = filesep;
    end
end

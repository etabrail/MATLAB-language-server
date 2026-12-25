function resultJson = resolveNamesToPaths(requestsJson)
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
    paths = repmat({''}, 1, n);
    errors = repmat({''}, 1, n);

    if isMATLABReleaseOlderThan('R2023b')
        for idx = 1:n
            item = getItem(items, idx);
            nm = char(string(item.name));
            cf = char(string(item.contextFile));
            try
                paths{idx} = char(string(matlabls.handlers.navigation.resolveNameToPath(nm, cf)));
            catch ME
                errors{idx} = ME.message;
            end
        end
        resultJson = jsonencode(struct('paths', {paths}, 'errors', {errors}));
        return;
    end

    % Step 1: Resolve each unique name once on the current MATLAB path.
    globalCache = containers.Map('KeyType', 'char', 'ValueType', 'char');
    globalErrs = containers.Map('KeyType', 'char', 'ValueType', 'char');
    pendingByDir = containers.Map('KeyType', 'char', 'ValueType', 'any');

    for idx = 1:n
        item = getItem(items, idx);
        nm = char(string(item.name));
        cf = char(string(item.contextFile));

        if isKey(globalErrs, nm)
            errors{idx} = globalErrs(nm);
            continue;
        end
        if isKey(globalCache, nm)
            resolved = globalCache(nm);
        else
            try
                resolved = char(string(matlabls.handlers.navigation.resolveNameToPath(nm, '')));
                globalCache(nm) = resolved;
            catch ME
                globalErrs(nm) = ME.message;
                errors{idx} = ME.message;
                continue;
            end
        end

        if ~isempty(resolved)
            paths{idx} = resolved;
        elseif ~isempty(cf)
            targetDir = computePackageRootDir(cf);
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

    % Step 2: Visit each unique package-root directory at most once and resolve
    % each unique still-unresolved name needed in that directory.
    if ~isempty(pendingByDir)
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
            dirCache = containers.Map('KeyType', 'char', 'ValueType', 'char');
            dirErrs = containers.Map('KeyType', 'char', 'ValueType', 'char');
            for j = 1:numel(indices)
                idx = indices(j);
                item = getItem(items, idx);
                nm = char(string(item.name));
                if isKey(dirErrs, nm)
                    errors{idx} = dirErrs(nm);
                    continue;
                end
                if isKey(dirCache, nm)
                    paths{idx} = dirCache(nm);
                else
                    try
                        resolved = char(string(matlabls.handlers.navigation.resolveNameToPath(nm, '')));
                        dirCache(nm) = resolved;
                        paths{idx} = resolved;
                    catch ME
                        dirErrs(nm) = ME.message;
                        errors{idx} = ME.message;
                    end
                end
            end
        end
        clear restoreCleanup;
    end

    resultJson = jsonencode(struct('paths', {paths}, 'errors', {errors}));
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

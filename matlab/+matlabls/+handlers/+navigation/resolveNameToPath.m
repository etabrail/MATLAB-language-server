function resolvedPath = resolveNameToPath(name, contextFile, replyId, groupSize)
    % RESOLVENAMETOPATH Resolves a name (e.g. "plot") to the respective file path which
    % corresponds to the definition of that name.
    %
    % Preserves MATLAB's current working directory on both success and thrown errors
    % via onCleanup when falling back to contextFile's package root directory.

    % Copyright 2025 - 2026 The MathWorks, Inc.

    [resolvedPath, currentFile] = resolvePath(name, contextFile);

    % If the name is not found and a contextFile was provided, try CDing to
    % the context file's package-root directory and searching again.
    if strlength(resolvedPath) == 0 && nargin >= 2 && strlength(string(contextFile)) > 0
        targetDir = computePackageRootDir(contextFile);
        if ~isempty(targetDir) && isfolder(targetDir)
            returnDir = cd(targetDir);
            cleanupObj = onCleanup(@() cd(returnDir));
            resolvedPath = resolvePath(name, contextFile);
            clear cleanupObj;
        end
    end
    if nargin == 4 && currentFile
        neighbors = matlabls.handlers.navigation.verifiedNeighbors(name, double(groupSize));
        matlabls.utils.sendLocalReply(replyId, [{resolvedPath}, neighbors]);
    elseif nargin >= 3
        matlabls.utils.sendLocalReply(replyId, resolvedPath);
    end
end

function [resolvedPath, currentFile] = resolvePath (name, contextFile)
    currentFile = false;
    if isMATLABReleaseOlderThan('R2023b')
        % For usage in R2023a and earlier
        [isFound, resolvedPath] = matlabls.internal.resolvePath(name, contextFile);
    elseif isMATLABReleaseOlderThan('R2024a')
        % For usage in R2023b only
        [isFound, resolvedPath] = matlab.internal.language.introspective.resolveFile(name, []);
    elseif isMATLABReleaseOlderThan('R2024b')
        % For usage in R2024a only
        ec = matlab.lang.internal.introspective.ExecutionContext;
        [isFound, resolvedPath] = matlab.lang.internal.introspective.resolveFile(name, ec);
    else
        % For usage in R2024b and later
        % Accept only an exact, unqualified M-file in MATLAB's current directory.
        % Leave packages, built-ins and other search path entries to resolveFile.
        if isvarname(name)
            candidate = builtin('which', char(name));
            if strcmp(candidate, [pwd filesep char(name) '.m'])
                resolvedPath = candidate;
                currentFile = true;
                return;
            end
        end
        ic = matlab.lang.internal.introspective.IntrospectiveContext.caller;
        [isFound, resolvedPath] = matlab.lang.internal.introspective.resolveFile(name, ic);
    end

    if ~isFound
        resolvedPath = '';
    end
end

function targetDir = computePackageRootDir (filePath)
    % Given a file path, computes the directory at the root-level of the
    % file's package structure. If the file is not within a package,
    % this returns the file's directory (or '' when no parent directory exists).

    parentDir = fileparts(char(string(filePath)));
    if isempty(parentDir)
        targetDir = '';
        return;
    end
    splitDirs = strsplit(parentDir, filesep, 'CollapseDelimiters', false);

    % Determine how far up the path we need to CD (exiting private/, @Class, and +pkg folders)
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

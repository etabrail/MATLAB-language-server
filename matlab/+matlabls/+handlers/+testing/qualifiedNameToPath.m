function p = qualifiedNameToPath(baseFolder, qualifiedName)

    % Copyright 2026 The MathWorks, Inc.

    parts = strsplit(qualifiedName, '.');
    folders = strcat('+', parts(1:end-1));
    p = fullfile(baseFolder, folders{:}, [parts{end} '.m']);

    if ~isfile(p)
        classFolderPath = fullfile(baseFolder, folders{:}, ['@' parts{end}], [parts{end} '.m']);
        if isfile(classFolderPath)
            p = classFolderPath;
        else
            resolved = which(qualifiedName);
            if ~isempty(resolved) && isfile(resolved)
                p = resolved;
            end
        end
    end
end

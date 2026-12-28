function preventSavingFolderToPath (folder, releaseYear)
    % Prevents the provided folder from being saved to the MATLAB path
    % when the `addpath` function is called.
    %
    % If `folder` represents a pathsep-delimited list of paths (e.g.
    % from `genpath`), each path is added to the excluded list.

    % Copyright 2025 The MathWorks, Inc.
    folders = strsplit(folder, pathsep);
    for f = folders
        if strlength(f) > 0
            if releaseYear < 2024
                matlab.internal.language.ExcludedPathStore.getInstance.setExcludedPathEntry(f);
            else
                matlab.internal.path.ExcludedPathStore.addToCurrentExcludeList(f);
            end
        end
    end
end

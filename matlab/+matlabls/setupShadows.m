function setupShadows(languageServerFolder, releaseYear)
    currentDirectory = pwd;
    cleanup = onCleanup(@() cd(currentDirectory));

    try
        % Capture the MATLAB functions before their shadows take precedence.
        cd(fullfile(matlabroot, 'toolbox', 'local'));
        originalRestoreDefaultPath = @restoredefaultpath;
        cd(fullfile(matlabroot, 'toolbox', 'matlab', 'codetools'));
        originalEdit = @edit;
        cd(matlabroot);

        % Add all shadows in one path update, in search order.
        root = fullfile(languageServerFolder, 'shadows');
        folders = fullfile(root, {'input', 'clc', 'edit', 'restoredefaultpath'});
        if releaseYear >= 2023
            folders(2) = [];
        end
        addpath(folders{:});

        restoredefaultpath('__SET__', originalRestoreDefaultPath, @() handleReset(languageServerFolder, releaseYear));
        % Wrap the handle to avoid dispatch to @function_handle/edit.
        edit('__SET__', {originalEdit});
    catch ME
        disp('Error while attempting to add shadow directories to path')
        disp(ME.message)
    end
end

function handleReset(languageServerFolder, releaseYear)
    addpath(languageServerFolder)
    matlabls.setupShadows(languageServerFolder, releaseYear)
end

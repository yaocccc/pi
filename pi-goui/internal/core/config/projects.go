package config

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
)

type Project struct {
	Name     string `json:"name"`
	Cwd      string `json:"cwd"`
	LastUsed uint64 `json:"lastUsed,omitempty"` // Monotonic operation sequence, assigned under the file lock.
}

func projectFile() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".pi", "projects.json"), nil
}

func LoadProjects() ([]Project, error) {
	path, err := projectFile()
	if err != nil {
		return nil, err
	}
	var projects []Project
	err = readJSON(path, &projects)
	return projects, err
}

// PreferredProject favors the launch directory, then recency. Ties favor the
// last array entry so legacy files (all zero sequences) retain creation order.
func PreferredProject(projects []Project, cwd string) int {
	best, local := 0, false
	for i, p := range projects {
		match := filepath.Clean(p.Cwd) == filepath.Clean(cwd)
		if (match && !local) || (match == local && p.LastUsed >= projects[best].LastUsed) {
			best, local = i, match
		}
	}
	return best // Zero also addresses the Add action in an empty picker.
}

func AddProject(project Project) ([]Project, error) {
	return updateProject(-1, project, nil)
}

func UseProject(index int, project Project) ([]Project, error) {
	if index < 0 {
		return nil, errors.New("invalid project index")
	}
	return updateProject(index, project, nil)
}

// DeleteProject removes only the saved registration. Reject a stale picker snapshot
// rather than deleting another entry after a concurrent edit.
func DeleteProject(index int, snapshot []Project) ([]Project, error) {
	if index < 0 || index >= len(snapshot) {
		return nil, errors.New("invalid project index")
	}
	return updateProject(index, snapshot[index], snapshot)
}

func updateProject(index int, project Project, deleting []Project) (projects []Project, err error) {
	path, err := projectFile()
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	release, err := lockFrontend(path + ".lock")
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, release()) }()
	if err = readJSON(path, &projects); err != nil {
		return nil, err
	}
	if deleting != nil {
		if !slices.Equal(projects, deleting) {
			return nil, errors.New("saved project list has changed")
		}
		projects = slices.Delete(projects, index, index+1)
		return projects, writeFrontendJSON(path, projects)
	}
	if index < 0 {
		index = len(projects)
		projects = append(projects, project)
	} else if index >= len(projects) || projects[index].Cwd != project.Cwd || projects[index].Name != project.Name {
		return nil, errors.New("saved project list has changed")
	}
	var last uint64
	for _, p := range projects {
		last = max(last, p.LastUsed)
	}
	if last == ^uint64(0) {
		return nil, errors.New("project sequence exhausted")
	}
	projects[index].LastUsed = last + 1
	return projects, writeFrontendJSON(path, projects)
}

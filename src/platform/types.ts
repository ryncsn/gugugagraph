export interface PlatformModule {
  id: string;
  code: string;
  title: string;
  route: string;
  subtitle: string;
  status: 'active' | 'planned';
}

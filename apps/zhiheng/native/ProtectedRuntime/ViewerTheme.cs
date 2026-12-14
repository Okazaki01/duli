using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Markup;

sealed partial class Runtime
{
    [DllImport("dwmapi.dll")]static extern int DwmSetWindowAttribute(nint handle,int attribute,ref int value,int size);
    static void ThemeWindow(Window target)
    {
        var background=new SolidColorBrush(Color.FromRgb(19,27,31));var surface=new SolidColorBrush(Color.FromRgb(35,49,55));var foreground=new SolidColorBrush(Color.FromRgb(224,234,236));
        target.Background=background;target.Foreground=foreground;target.FontFamily=new FontFamily("Segoe UI");
        target.Icon=new BitmapImage(new Uri("pack://application:,,,/Duli.ProtectedRuntime;component/brand.png"));
        var button=new Style(typeof(Button));button.Setters.Add(new Setter(Control.BackgroundProperty,surface));button.Setters.Add(new Setter(Control.ForegroundProperty,foreground));button.Setters.Add(new Setter(Control.BorderBrushProperty,new SolidColorBrush(Color.FromRgb(80,108,117))));button.Setters.Add(new Setter(Control.PaddingProperty,new Thickness(12,7,12,7)));target.Resources[typeof(Button)]=button;
        var password=new Style(typeof(PasswordBox));password.Setters.Add(new Setter(Control.BackgroundProperty,surface));password.Setters.Add(new Setter(Control.ForegroundProperty,foreground));target.Resources[typeof(PasswordBox)]=password;
        // This markup is an application constant, never document or plugin input.
        var combo=(Style)XamlReader.Parse("""
        <Style xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" TargetType="ComboBox">
          <Setter Property="Foreground" Value="#E0EAEC"/><Setter Property="Background" Value="#233137"/>
          <Setter Property="ItemContainerStyle"><Setter.Value><Style TargetType="ComboBoxItem"><Setter Property="Padding" Value="12,8"/><Setter Property="Foreground" Value="#E0EAEC"/><Setter Property="Background" Value="#233137"/><Style.Triggers><Trigger Property="IsHighlighted" Value="True"><Setter Property="Background" Value="#3A535B"/></Trigger></Style.Triggers></Style></Setter.Value></Setter>
          <Setter Property="Template"><Setter.Value><ControlTemplate TargetType="ComboBox"><Grid>
            <Border Background="{TemplateBinding Background}" BorderBrush="#506C75" BorderThickness="1" CornerRadius="5"><ToggleButton Background="Transparent" BorderThickness="0" Foreground="{TemplateBinding Foreground}" IsChecked="{Binding IsDropDownOpen, RelativeSource={RelativeSource TemplatedParent},Mode=TwoWay}"><DockPanel Margin="8"><TextBlock DockPanel.Dock="Right" Text="⌄" Margin="14,0,0,0"/><ContentPresenter Content="{TemplateBinding SelectionBoxItem}"/></DockPanel></ToggleButton></Border>
            <Popup IsOpen="{TemplateBinding IsDropDownOpen}" Placement="Bottom" AllowsTransparency="True" Focusable="False"><Border Background="#233137" BorderBrush="#506C75" BorderThickness="1" CornerRadius="4"><ScrollViewer MaxHeight="320"><ItemsPresenter/></ScrollViewer></Border></Popup>
          </Grid></ControlTemplate></Setter.Value></Setter>
        </Style>
        """);target.Resources[typeof(ComboBox)]=combo;
        var scrollbar=(Style)XamlReader.Parse("""
        <Style xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" TargetType="ScrollBar"><Setter Property="Width" Value="7"/><Setter Property="Background" Value="#233137"/><Style.Triggers><Trigger Property="Orientation" Value="Horizontal"><Setter Property="Height" Value="7"/><Setter Property="Width" Value="Auto"/></Trigger></Style.Triggers></Style>
        """);target.Resources[typeof(System.Windows.Controls.Primitives.ScrollBar)]=scrollbar;
        target.SourceInitialized+=(_,_)=>{int dark=1;var handle=new WindowInteropHelper(target).Handle;if(DwmSetWindowAttribute(handle,20,ref dark,4)!=0)_=DwmSetWindowAttribute(handle,19,ref dark,4);};
    }
}
